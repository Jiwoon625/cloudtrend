import { gzipSync, gunzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chartPreparationPath, type ChartPreparationStatus } from "./chartPreparation";
import { chartReadyPath, type ChartIdentity } from "./instrumentChartContract";
import {
  createChartBundleReuse,
  readChartBundle,
  warmRecentCharts,
  type ChartContext,
} from "./instrumentChartStore.server";
import { warmFullInstrumentCharts } from "./fullInstrumentCharts.server";
import {
  downloadStorageObject,
  storageReadBudget,
  STORAGE_VERIFY_READ_RETRIES,
  STORAGE_VERIFY_READ_RETRY_DELAYS_MS,
  type StorageReadRetryOptions,
} from "./storageReadRetry";
import { retryIdempotentStorageUpload } from "../../scripts/storage-upload-retry";
import { logStage } from "./pipelineStageLog";

export async function writeChartPreparationStatus(
  client: SupabaseClient,
  uid: string,
  value: ChartPreparationStatus,
) {
  const objectPath = `${uid}/${chartPreparationPath(value)}`;
  const bytes = gzipSync(JSON.stringify({ status: value }));
  try {
    await retryIdempotentStorageUpload(
      async () => {
        const { error } = await client.storage.from("cloudtrend-data").upload(objectPath, bytes, {
          upsert: true,
          contentType: "application/octet-stream",
          cacheControl: "0",
        });
        if (error) throw error;
      },
      { bucket: "cloudtrend-data", objectPath, bytes: bytes.byteLength },
    );
  } catch {
    throw new Error("차트 준비 상태 저장 실패");
  }
}

/** Both publication and repair must transition the same revision status after readback. */
export async function prepareVerifiedCharts(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  ctx: ChartContext,
  options: {
    includeStocks?: boolean;
    readOptions?: StorageReadRetryOptions;
    progress?: (completed: number, total: number) => Promise<void> | void;
    assertCurrent?: () => Promise<void>;
  } = {},
) {
  const budget = options.readOptions ?? {
    ...storageReadBudget(40 * 60_000),
    timeoutMs: 20_000,
    retries: STORAGE_VERIFY_READ_RETRIES,
    delaysMs: STORAGE_VERIFY_READ_RETRY_DELAYS_MS,
  };
  let recent = false;
  const expected = {
    stocks: ctx.analysis.rows.filter((row) => row.instrument.instrumentType !== "ETF").length,
    etfs: ctx.analysis.rows.filter((row) => row.instrument.instrumentType === "ETF").length,
  };
  const save = (status: ChartPreparationStatus["status"], full = false) =>
    writeChartPreparationStatus(client, uid, {
      version: "chart-preparation-v1",
      inputFingerprint: identity.inputFingerprint,
      resultDigest: identity.resultDigest,
      status,
      recent,
      full,
      updatedAt: new Date().toISOString(),
      expected,
    });
  // One reuse scope for the whole publication: recent buckets prepared here are
  // verified from memory instead of being downloaded again per symbol.
  const reuse = createChartBundleReuse();
  try {
    const includeStocks = options.includeStocks !== false;
    logStage("chart-verification-started", { includeStocks });
    await options.assertCurrent?.();
    await save("PREPARING");
    await warmRecentCharts(client, uid, identity, ctx, budget, reuse);
    recent = true;
    logStage("recent-charts-verified");
    await save("PREPARING");
    const coverage = await warmFullInstrumentCharts(client, uid, identity, ctx, {
      includeStocks,
      readOptions: budget,
      reuse,
      progress: async (completed, total) => {
        if (completed === total || completed % 64 === 0)
          logStage("full-history-charts-progress", { completed, total });
        await options.progress?.(completed, total);
      },
    });
    await options.assertCurrent?.();
    const full =
      includeStocks || ctx.analysis.rows.every((row) => row.instrument.instrumentType === "ETF");
    await save(full ? "COMPLETED_VERIFIED" : "INCOMPLETE", full);
    logStage("chart-verification-completed", {
      full,
      etfCharts: coverage.filter((item) => item.kind === "ETF").length,
      stockCharts: coverage.filter((item) => item.kind === "STOCK").length,
    });
    return { coverage, recent, full };
  } catch (error) {
    logStage("chart-verification-failed", {
      error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    });
    await save("INCOMPLETE").catch(() =>
      console.warn("차트 미완료 상태 저장 실패: 완료로 간주하지 않습니다."),
    );
    throw error;
  }
}

/** Status is independent of screening scores/digests and scoped to the current owner/revision. */
function statusState(
  identity: ChartIdentity,
  status: ChartPreparationStatus["status"],
  recent = false,
  full = false,
): ChartPreparationStatus {
  return {
    version: "chart-preparation-v1",
    inputFingerprint: identity.inputFingerprint,
    resultDigest: identity.resultDigest,
    status,
    recent,
    full,
  };
}

type SavedStatus =
  { kind: "saved"; status: ChartPreparationStatus } | { kind: "missing" } | { kind: "unknown" };

async function readSavedStatus(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  budget: StorageReadRetryOptions,
): Promise<SavedStatus> {
  const response = await downloadStorageObject(
    client,
    "cloudtrend-data",
    `${uid}/${chartPreparationPath(identity)}`,
    { ...budget, fresh: true },
  );
  if (response.status === "failed") return { kind: "unknown" };
  if (response.status === "missing") return { kind: "missing" };
  const saved = JSON.parse(
    gunzipSync(new Uint8Array(await response.data.arrayBuffer())).toString(),
  ) as Record<string, ChartPreparationStatus>;
  const status = saved?.["status"];
  if (
    !status ||
    status.version !== "chart-preparation-v1" ||
    status.inputFingerprint !== identity.inputFingerprint ||
    status.resultDigest !== identity.resultDigest ||
    !["PREPARING", "INCOMPLETE", "COMPLETED_VERIFIED"].includes(status.status)
  )
    return { kind: "unknown" };
  return { kind: "saved", status };
}

async function verifyStatusMarkers(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  expected: { stocks: number; etfs: number },
  budget: StorageReadRetryOptions,
): Promise<ChartPreparationStatus> {
  // Older releases have only readiness markers. Never interpret a missing marker/read error as ready.
  const markers = await Promise.all(
    (["scored", "etf"] as const).map(async (kind) => {
      const recent = await readChartBundle<{ buckets: number }>(
        client,
        uid,
        chartReadyPath(identity, kind),
        budget,
      );
      const full = await readChartBundle<{ symbols: number; readbackVerified: boolean }>(
        client,
        uid,
        chartReadyPath(identity, kind).replace("-ready", "-all-ready"),
        budget,
      );
      return {
        recent: typeof recent?.["ready"]?.buckets === "number" && recent["ready"].buckets >= 0,
        full:
          full?.["ready"]?.readbackVerified === true &&
          full["ready"].symbols === (kind === "etf" ? expected.etfs : expected.stocks),
      };
    }),
  );
  const recent = markers.every((x) => x.recent),
    full = markers.every((x) => x.full);
  return statusState(identity, recent && full ? "COMPLETED_VERIFIED" : "PREPARING", recent, full);
}

export async function readChartPreparationStatus(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  expected: { stocks: number; etfs: number },
  budget: StorageReadRetryOptions = storageReadBudget(),
): Promise<ChartPreparationStatus> {
  try {
    const saved = await readSavedStatus(client, uid, identity, budget);
    if (saved.kind === "unknown") return statusState(identity, "UNKNOWN");
    if (saved.kind === "saved" && saved.status.status !== "COMPLETED_VERIFIED")
      return statusState(identity, saved.status.status);
    return await verifyStatusMarkers(client, uid, identity, expected, budget);
  } catch {
    return statusState(identity, "UNKNOWN");
  }
}

/**
 * Polling path: reads only the small status object (and tiny readiness markers
 * once it claims completion). It never downloads the screening pointer.
 * Returns null when the caller must fall back to the full session check:
 * no status object yet (older publication) or a completed status written
 * before expected counts were stored with it.
 */
export async function readChartPreparationStatusLightweight(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  budget: StorageReadRetryOptions = storageReadBudget(),
): Promise<ChartPreparationStatus | null> {
  try {
    const saved = await readSavedStatus(client, uid, identity, budget);
    if (saved.kind === "unknown") return statusState(identity, "UNKNOWN");
    if (saved.kind === "missing") return null;
    if (saved.status.status !== "COMPLETED_VERIFIED")
      return statusState(identity, saved.status.status);
    const expected = saved.status.expected;
    if (
      !expected ||
      !Number.isInteger(expected.stocks) ||
      !Number.isInteger(expected.etfs) ||
      expected.stocks < 0 ||
      expected.etfs < 0
    )
      return null;
    return await verifyStatusMarkers(client, uid, identity, expected, budget);
  } catch {
    return statusState(identity, "UNKNOWN");
  }
}
