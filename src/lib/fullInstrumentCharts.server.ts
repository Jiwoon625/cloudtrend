import {
  STORAGE_READ_RETRIES,
  STORAGE_VERIFY_READ_RETRIES,
  STORAGE_VERIFY_READ_RETRY_DELAYS_MS,
  type StorageReadRetryOptions,
} from "./storageReadRetry";
import { gzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EtfInstrumentChartBundle } from "./engine/etfInstrumentChart";
import {
  assertChartMatchesCard,
  assertEtfChartMatchesCard,
  chartPath,
  chartReadyPath,
  type ChartIdentity,
  type ChartKind,
} from "./instrumentChartContract";
import {
  createChartBundleReuse,
  prepareChartBucket,
  readStoredChartBundleVerified,
  type ChartBundle,
  type ChartBundleReuse,
  type ChartContext,
  type PreparedChart,
} from "./instrumentChartStore.server";
import { stableCacheJson } from "./screeningCacheContract";
import { validDate } from "./ledger/date";
import { retryIdempotentStorageUpload } from "../../scripts/storage-upload-retry";

export interface FullChartCoverage {
  symbol: string;
  kind: "ETF" | "STOCK";
  points: number;
  firstDate: string | null;
  lastDate: string | null;
  m0Observations: number | null;
  latestM0: number | null;
}

/** Derived results only: no input registration, screening, signals or ledger writes.
 * Every symbol is an independent resume point. Null M0 warmup is retained rather
 * than backfilled with today's score; recent and full windows must agree exactly.
 */
export async function warmFullInstrumentCharts(
  client: SupabaseClient,
  owner: string,
  identity: ChartIdentity,
  ctx: ChartContext,
  options: {
    includeStocks?: boolean;
    readOptions?: StorageReadRetryOptions;
    progress?: (completed: number, total: number) => Promise<void> | void;
    /** Shared with recent-chart preparation so buckets are read once per run. */
    reuse?: ChartBundleReuse;
  } = {},
): Promise<FullChartCoverage[]> {
  const reuse = options.reuse ?? createChartBundleReuse();
  const readOptions: StorageReadRetryOptions = options.readOptions ?? {
    retries: STORAGE_VERIFY_READ_RETRIES,
    delaysMs: STORAGE_VERIFY_READ_RETRY_DELAYS_MS,
  };
  const rows = ctx.analysis.rows.filter(
    (row) => row.instrument.instrumentType === "ETF" || options.includeStocks,
  );
  const coverage: FullChartCoverage[] = [];
  const failedRows: Array<{ row: (typeof rows)[number]; reason: string }> = [];

  const verifyRow = async (
    row: (typeof rows)[number],
    attemptOptions: StorageReadRetryOptions | undefined,
  ): Promise<FullChartCoverage> => {
    const symbol = row.instrument.symbol;
    const etf = row.instrument.instrumentType === "ETF";
    const kind: ChartKind = etf ? "etf" : "scored";
    const priceKind: ChartKind = etf ? "etf-prices" : "prices";
    const validate = (bundle: ChartBundle) => {
      if (!bundle.chart.length) throw new Error("Empty full-history chart");
      let previous = "";
      for (const point of bundle.chart) {
        if (
          !validDate(point.tradeDate) ||
          point.tradeDate <= previous ||
          point.tradeDate > ctx.analysis.asOfDate
        )
          throw new Error("Invalid full-history date order");
        previous = point.tradeDate;
      }
      if (etf) assertEtfChartMatchesCard(bundle as EtfInstrumentChartBundle, ctx.analysis, symbol);
      else assertChartMatchesCard((bundle as PreparedChart).chart, ctx.analysis, symbol);
    };
    let full = await prepareChartBucket(
      client,
      owner,
      identity,
      ctx,
      symbol,
      "all",
      kind,
      false,
      false,
      attemptOptions,
      reuse,
    );
    try {
      validate(full);
    } catch {
      full = await prepareChartBucket(
        client,
        owner,
        identity,
        ctx,
        symbol,
        "all",
        kind,
        false,
        true,
        attemptOptions,
      );
      validate(full);
    }
    const fullPrices = await prepareChartBucket(
      client,
      owner,
      identity,
      ctx,
      symbol,
      "all",
      priceKind,
      false,
      false,
      attemptOptions,
      reuse,
    );
    const recent = await prepareChartBucket(
      client,
      owner,
      identity,
      ctx,
      symbol,
      "120",
      kind,
      false,
      false,
      attemptOptions,
      reuse,
    );
    if (stableCacheJson(full.chart.slice(-120)) !== stableCacheJson(recent.chart))
      throw new Error("Full and recent score histories differ");
    if (
      etf &&
      stableCacheJson((full as EtfInstrumentChartBundle).underlying.slice(-120)) !==
        stableCacheJson((recent as EtfInstrumentChartBundle).underlying)
    )
      throw new Error("Full and recent underlying histories differ");
    // Readback: storage metadata (eTag = MD5 of the exact bytes read/written
    // above, plus size) proves the stored object without downloading the
    // full history again. Any metadata doubt falls back to the download
    // comparison below, unchanged.
    const fullPath = chartPath(identity, symbol, "all", kind);
    const fullPricesPath = chartPath(identity, symbol, "all", priceKind);
    const stored = await readStoredChartBundleVerified(
      client,
      owner,
      fullPath,
      reuse.meta.get(fullPath),
      { [symbol]: full },
      attemptOptions,
    );
    const storedPrices = await readStoredChartBundleVerified(
      client,
      owner,
      fullPricesPath,
      reuse.meta.get(fullPricesPath),
      { [symbol]: fullPrices },
      attemptOptions,
    );
    if (!stored?.[symbol] || !storedPrices?.[symbol])
      throw new Error("Full-history readback is missing");
    if (stableCacheJson(stored[symbol]) !== stableCacheJson(full))
      throw new Error("Full-history readback differs");
    validate(stored[symbol]!);
    if (
      etf &&
      stableCacheJson(storedPrices[symbol]!.chart) !==
        stableCacheJson(
          full.chart.map(({ tradeDate, close, volume }) => ({ tradeDate, close, volume })),
        )
    )
      throw new Error("ETF price/volume observations differ from M0 chart");
    const chart = full as EtfInstrumentChartBundle;
    return {
      symbol,
      kind: etf ? "ETF" : "STOCK",
      points: full.chart.length,
      firstDate: full.chart[0]?.tradeDate ?? null,
      lastDate: full.chart.at(-1)?.tradeDate ?? null,
      m0Observations: etf ? chart.chart.filter((point) => point.m0Score !== null).length : null,
      latestM0: etf ? (chart.chart.at(-1)?.m0Score ?? null) : null,
    } satisfies FullChartCoverage;
  };

  for (let offset = 0; offset < rows.length; offset += 8) {
    if (readOptions.deadlineMs !== undefined && Date.now() >= readOptions.deadlineMs)
      throw new Error(
        `Full-history verification deadline exceeded: ${coverage.length}/${rows.length} verified`,
      );
    const batch = rows.slice(offset, offset + 8);
    const settled = await Promise.allSettled(batch.map((row) => verifyRow(row, readOptions)));
    settled.forEach((result, index) => {
      if (result.status === "fulfilled") coverage.push(result.value);
      else
        failedRows.push({
          row: batch[index]!,
          reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
    });
    await options.progress?.(Math.min(offset + 8, rows.length), rows.length);
  }

  // A transient Storage 403/5xx can outlast the per-read retry budget. Re-verify ONLY the
  // failed symbols once with a wider retry/backoff window; every other symbol is already
  // verified, and an independent resume point neither rewrites nor re-reads them.
  if (failedRows.length) {
    const deadline = readOptions.deadlineMs;
    if (deadline === undefined || Date.now() < deadline) {
      const recheckOptions: StorageReadRetryOptions = {
        ...readOptions,
        retries: Math.max(readOptions.retries ?? STORAGE_READ_RETRIES, STORAGE_VERIFY_READ_RETRIES),
        delaysMs: readOptions.delaysMs ?? STORAGE_VERIFY_READ_RETRY_DELAYS_MS,
      };
      const retried = failedRows.splice(0, failedRows.length);
      const symbols = retried.map((item) => item.row.instrument.symbol);
      console.warn(
        `전체 차트 검증 실패 ${retried.length}종목만 재확인합니다: ${symbols.join(", ")}`,
      );
      for (let offset = 0; offset < retried.length; offset += 8) {
        if (deadline !== undefined && Date.now() >= deadline) {
          failedRows.push(...retried.slice(offset));
          break;
        }
        const batch = retried.slice(offset, offset + 8);
        const settled = await Promise.allSettled(
          batch.map((item) => verifyRow(item.row, recheckOptions)),
        );
        settled.forEach((result, index) => {
          if (result.status === "fulfilled") coverage.push(result.value);
          else
            failedRows.push({
              row: batch[index]!.row,
              reason:
                result.reason instanceof Error ? result.reason.message : String(result.reason),
            });
        });
      }
      console.info(
        JSON.stringify({
          event: "full-history-recheck",
          failed: retried.length,
          recovered: retried.length - failedRows.length,
          stillFailed: failedRows.length,
        }),
      );
    }
  }
  if (failedRows.length)
    throw new Error(
      `Full-history chart verification failed (${failedRows.length}): ${failedRows
        .map((item) => `${item.row.instrument.symbol}: ${item.reason}`)
        .join(" | ")}`,
    );
  if (readOptions.deadlineMs !== undefined && Date.now() >= readOptions.deadlineMs)
    throw new Error("Full-history verification deadline exceeded before completion markers");
  for (const kind of options.includeStocks ? (["etf", "scored"] as const) : (["etf"] as const)) {
    const readyPath = chartReadyPath(identity, kind).replace(
      "-ready.json.gz",
      "-all-ready.json.gz",
    );
    const count = coverage.filter(
      (item) => item.kind === (kind === "etf" ? "ETF" : "STOCK"),
    ).length;
    const markerPath = `${owner}/${readyPath}`;
    const markerBytes = gzipSync(
      JSON.stringify({ ready: { symbols: count, readbackVerified: true } }),
    );
    try {
      await retryIdempotentStorageUpload(
        async () => {
          const { error } = await client.storage
            .from("cloudtrend-data")
            .upload(markerPath, markerBytes, {
              contentType: "application/octet-stream",
              upsert: true,
            });
          if (error) throw error;
        },
        { bucket: "cloudtrend-data", objectPath: markerPath, bytes: markerBytes.byteLength },
      );
    } catch {
      throw new Error("Full-history completion marker upload failed");
    }
  }
  return coverage;
}
