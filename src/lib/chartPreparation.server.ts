import { gzipSync, gunzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chartPreparationPath, type ChartPreparationStatus } from "./chartPreparation";
import { chartReadyPath, type ChartIdentity } from "./instrumentChartContract";
import {
  readChartBundle,
  warmRecentCharts,
  type ChartContext,
} from "./instrumentChartStore.server";
import { warmFullInstrumentCharts } from "./fullInstrumentCharts.server";
import {
  downloadStorageObject,
  storageReadBudget,
  type StorageReadRetryOptions,
} from "./storageReadRetry";

export async function writeChartPreparationStatus(
  client: SupabaseClient,
  uid: string,
  value: ChartPreparationStatus,
) {
  const { error } = await client.storage
    .from("cloudtrend-data")
    .upload(`${uid}/${chartPreparationPath(value)}`, gzipSync(JSON.stringify({ status: value })), {
      upsert: true,
      contentType: "application/octet-stream",
      cacheControl: "0",
    });
  if (error) throw new Error("차트 준비 상태 저장 실패");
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
  const budget = options.readOptions ?? { ...storageReadBudget(40 * 60_000), timeoutMs: 20_000 };
  let recent = false;
  const save = (status: ChartPreparationStatus["status"], full = false) =>
    writeChartPreparationStatus(client, uid, {
      version: "chart-preparation-v1",
      inputFingerprint: identity.inputFingerprint,
      resultDigest: identity.resultDigest,
      status,
      recent,
      full,
      updatedAt: new Date().toISOString(),
    });
  try {
    await options.assertCurrent?.();
    await save("PREPARING");
    await warmRecentCharts(client, uid, identity, ctx, budget);
    recent = true;
    await save("PREPARING");
    const coverage = await warmFullInstrumentCharts(client, uid, identity, ctx, {
      includeStocks: options.includeStocks !== false,
      readOptions: budget,
      ...(options.progress ? { progress: options.progress } : {}),
    });
    await options.assertCurrent?.();
    const full =
      options.includeStocks !== false ||
      ctx.analysis.rows.every((row) => row.instrument.instrumentType === "ETF");
    await save(full ? "COMPLETED_VERIFIED" : "INCOMPLETE", full);
    return { coverage, recent, full };
  } catch (error) {
    await save("INCOMPLETE").catch(() =>
      console.warn("차트 미완료 상태 저장 실패: 완료로 간주하지 않습니다."),
    );
    throw error;
  }
}

/** Status is independent of screening scores/digests and scoped to the current owner/revision. */
export async function readChartPreparationStatus(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  expected: { stocks: number; etfs: number },
  budget: StorageReadRetryOptions = storageReadBudget(),
): Promise<ChartPreparationStatus> {
  const state = (
    status: ChartPreparationStatus["status"],
    recent = false,
    full = false,
  ): ChartPreparationStatus => ({
    version: "chart-preparation-v1",
    inputFingerprint: identity.inputFingerprint,
    resultDigest: identity.resultDigest,
    status,
    recent,
    full,
  });
  try {
    const response = await downloadStorageObject(
      client,
      "cloudtrend-data",
      `${uid}/${chartPreparationPath(identity)}`,
      { ...budget, fresh: true },
    );
    if (response.status === "failed") return state("UNKNOWN");
    const saved =
      response.status === "missing"
        ? null
        : (JSON.parse(
            gunzipSync(new Uint8Array(await response.data.arrayBuffer())).toString(),
          ) as Record<string, ChartPreparationStatus>);
    const status = saved?.["status"];
    if (
      saved &&
      (!status ||
        status.version !== "chart-preparation-v1" ||
        status.inputFingerprint !== identity.inputFingerprint ||
        status.resultDigest !== identity.resultDigest ||
        !["PREPARING", "INCOMPLETE", "COMPLETED_VERIFIED"].includes(status.status))
    )
      return state("UNKNOWN");
    if (status && status.status !== "COMPLETED_VERIFIED") return state(status.status);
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
    return state(recent && full ? "COMPLETED_VERIFIED" : "PREPARING", recent, full);
  } catch {
    return state("UNKNOWN");
  }
}
