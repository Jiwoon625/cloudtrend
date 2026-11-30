import { gzipSync, gunzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chartPreparationPath, type ChartPreparationStatus } from "./chartPreparation";
import { chartReadyPath, type ChartIdentity } from "./instrumentChartContract";
import { readChartBundle } from "./instrumentChartStore.server";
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
    ...identity,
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
