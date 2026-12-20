import { createHash } from "node:crypto";
import { buildFullUniverseSectorDataset } from "./engine/sectorRotationFullUniverse";
import { chartSavedUniverse } from "./chartSavedUniverse";
import { deterministicAnalysis, stableCacheJson } from "./screeningCacheContract";
import { gzipSync, gunzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  compactChartSeries,
  instrumentChartPoint,
  chartScoreHistory,
  type InstrumentChart,
  type InstrumentChartRange,
} from "./engine/instrumentChart";
import type { MarketDataset } from "./engine/dataset";
import type { AnalysisResult } from "./engine/pipeline";
import type { ScoringConfig } from "./engine/scoring";
import type { OperationalIndexProvider } from "./operationalUnderlyingIndex";
import {
  buildEtfInstrumentChart,
  etfObservedPriceChart,
  type EtfInstrumentChartBundle,
} from "./engine/etfInstrumentChart";
import {
  chartPath,
  chartReadyPath,
  assertChartMatchesCard,
  assertEtfChartMatchesCard,
  type ChartIdentity,
  type ChartKind,
} from "./instrumentChartContract";
import { downloadStorageObject, type StorageReadRetryOptions } from "./storageReadRetry";
import { retryIdempotentStorageUpload } from "../../scripts/storage-upload-retry";
const BUCKET = "cloudtrend-data";
export interface ChartContext {
  dataset: MarketDataset;
  analysis: AnalysisResult;
  config: ScoringConfig;
  operationalIndex?: OperationalIndexProvider | undefined;
}
/** Restore chart inputs without rerunning portfolio/onset/full-screening analysis. */
export function restoreChartContext(
  rawDataset: MarketDataset,
  analysis: AnalysisResult,
  config: ScoringConfig,
  expectedDigest: string,
  operationalIndex?: OperationalIndexProvider,
): ChartContext {
  const digest = createHash("sha256")
    .update(stableCacheJson(deterministicAnalysis(analysis)))
    .digest("hex");
  if (digest !== expectedDigest)
    throw new Error("저장된 스크리닝 결과 검증에 실패했습니다. 스크리닝을 다시 실행해 주세요.");
  return {
    dataset: buildFullUniverseSectorDataset(chartSavedUniverse(rawDataset, analysis)),
    analysis,
    config,
    ...(operationalIndex ? { operationalIndex } : {}),
  };
}
// Bounded opportunistic server memory reuse, always scoped to user and immutable revision.
let recent: { key: string; at: number; context: ChartContext } | undefined;
const key = (uid: string, i: ChartIdentity) => `${uid}:${i.inputFingerprint}:${i.resultDigest}`;
export function primeChartContext(
  uid: string,
  inputFingerprint: string,
  resultDigest: string,
  context: ChartContext,
) {
  recent = { key: key(uid, { inputFingerprint, resultDigest }), at: Date.now(), context };
}
export function cachedChartContext(uid: string, i: ChartIdentity) {
  if (recent && Date.now() - recent.at > 5 * 60_000) recent = undefined;
  if (recent?.key !== key(uid, i)) return undefined;
  recent.at = Date.now();
  return recent.context;
}
export function priceChart(ctx: ChartContext, symbol: string, range: InstrumentChartRange) {
  const bars = ctx.dataset.bars[symbol] ?? [];
  return {
    chart: (range === "120" ? bars.slice(-120) : bars).map((b) => ({
      tradeDate: b.tradeDate,
      close: b.close,
      volume: b.volume,
    })),
    history: [],
  };
}
export function scoredChart(ctx: ChartContext, symbol: string, range: InstrumentChartRange) {
  const chart = compactChartSeries(ctx.dataset, symbol, range, ctx.config);
  assertChartMatchesCard(chart, ctx.analysis, symbol);
  return { chart, history: chartScoreHistory(chart) };
}
/** Same point evaluator, yielding on a time budget instead of a timer per five points. */
async function responsiveScoredChart(
  ctx: ChartContext,
  symbol: string,
  range: InstrumentChartRange,
) {
  const bars = ctx.dataset.bars[symbol] ?? [];
  const chart: InstrumentChart = [];
  // Give the parallel price-only request a turn even for short, already-warm series.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  let batchStarted = performance.now();
  for (
    let index = range === "all" ? 0 : Math.max(0, bars.length - 120);
    index < bars.length;
    index++
  ) {
    chart.push(instrumentChartPoint(ctx.dataset, symbol, index, ctx.config));
    if (index < bars.length - 1 && performance.now() - batchStarted >= 32) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      batchStarted = performance.now();
    }
  }
  assertChartMatchesCard(chart, ctx.analysis, symbol);
  return { chart, history: chartScoreHistory(chart) };
}
export type PreparedChart = ReturnType<typeof scoredChart>;
export type PriceChart = ReturnType<typeof priceChart>;
export type EtfPriceChart = ReturnType<typeof etfObservedPriceChart>;
export type ChartBundle = PreparedChart | PriceChart | EtfPriceChart | EtfInstrumentChartBundle;

/** Content identity of a stored bundle, captured from the exact bytes read or
 * written so readback can be verified against storage metadata (eTag/size)
 * instead of downloading the whole object again. */
export interface ChartBundleMeta {
  md5: string;
  byteLength: number;
  source: "stored" | "written";
}
/**
 * Reuse scope for one publication/verification run.
 * - `recent` keeps parsed 120-day bucket bundles: 64 buckets shared by every
 *   symbol, so each bucket is downloaded at most once per run instead of once
 *   per symbol in it.
 * - `meta` keeps only hashes/sizes for full-history bundles, never the parsed
 *   history itself, so memory stays bounded.
 */
export interface ChartBundleReuse {
  recent: Map<string, Promise<Record<string, ChartBundle> | null>>;
  meta: Map<string, ChartBundleMeta>;
}
export function createChartBundleReuse(): ChartBundleReuse {
  return { recent: new Map(), meta: new Map() };
}
function bundleMeta(bytes: Uint8Array, source: ChartBundleMeta["source"]): ChartBundleMeta {
  return {
    md5: createHash("md5").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    source,
  };
}

async function readChartBundleRaw<T>(
  client: SupabaseClient,
  uid: string,
  path: string,
  retryOptions?: StorageReadRetryOptions,
): Promise<{ bundle: Record<string, T> | null; meta?: ChartBundleMeta }> {
  const objectPath = `${uid}/${path}`;
  // A missing bundle still means "regenerate" (null); a transient storage failure is
  // retried inside the reader so one flaky 403 cannot fail the whole screening run.
  const outcome = await downloadStorageObject(client, BUCKET, objectPath, {
    ...(retryOptions ?? {}),
    onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
      console.warn(
        `차트 캐시 읽기 일시 오류, ${delayMs}ms 후 재시도 (${attempt}/${maxAttempts}): ${path} ${error.statusCode ?? ""} ${error.message ?? "<none>"}`,
      );
      retryOptions?.onRetry?.({ attempt, maxAttempts, delayMs, error });
    },
  });
  if (outcome.attempts > 1)
    console.info(
      JSON.stringify({
        event: "chart-storage-read",
        path,
        status: outcome.status,
        attempts: outcome.attempts,
      }),
    );
  if (outcome.status === "missing") return { bundle: null };
  if (outcome.status === "failed")
    throw new Error(
      `차트 캐시 읽기 실패: ${outcome.error.message?.trim() || "<none>"} (${outcome.attempts}회 시도)`,
    );
  const bytes = new Uint8Array(await outcome.data.arrayBuffer());
  try {
    return {
      bundle: JSON.parse(gunzipSync(bytes).toString()) as Record<string, T>,
      meta: bundleMeta(bytes, "stored"),
    };
  } catch (error) {
    console.warn("손상된 차트 캐시를 다시 생성합니다.", error);
    return { bundle: null };
  }
}

export async function readChartBundle<T>(
  client: SupabaseClient,
  uid: string,
  path: string,
  retryOptions?: StorageReadRetryOptions,
): Promise<Record<string, T> | null> {
  return (await readChartBundleRaw<T>(client, uid, path, retryOptions)).bundle;
}

/**
 * Verify a stored bundle without downloading it when storage metadata proves
 * the exact bytes: eTag must equal the MD5 of the bytes we read/wrote and the
 * size must match. Any doubt (no info API, metadata error, eTag in another
 * format, mismatch) falls back to the full download comparison, so
 * verification accuracy never depends on metadata being available.
 * Returns the bundle to validate: the in-memory copy when metadata proves it
 * identical, otherwise the downloaded copy (null when missing).
 */
export async function readStoredChartBundleVerified(
  client: SupabaseClient,
  uid: string,
  path: string,
  meta: ChartBundleMeta | undefined,
  inMemory: Record<string, ChartBundle>,
  retryOptions?: StorageReadRetryOptions,
): Promise<Record<string, ChartBundle> | null> {
  if (meta) {
    try {
      const api = client.storage.from(BUCKET) as unknown as {
        info?: (objectPath: string) => Promise<{
          data: { metadata?: Record<string, unknown> } | null;
          error: unknown;
        }>;
      };
      if (typeof api.info === "function") {
        // Bound the metadata probe by the same read budget; a stalled probe
        // must fall back to the download check instead of blocking forever.
        const remaining =
          retryOptions?.deadlineMs !== undefined
            ? retryOptions.deadlineMs - Date.now()
            : Number.POSITIVE_INFINITY;
        const timeoutMs = Math.min(retryOptions?.timeoutMs ?? 20_000, remaining);
        if (timeoutMs <= 0) throw new Error("metadata probe budget exhausted");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const { data, error } = await Promise.race([
          api.info(`${uid}/${path}`),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("metadata probe timed out")), timeoutMs);
          }),
        ]).finally(() => clearTimeout(timer));
        const metadata = !error ? data?.metadata : undefined;
        const etag = String(metadata?.["eTag"] ?? metadata?.["etag"] ?? "")
          .replace(/^"|"$/g, "")
          .toLowerCase();
        const size = Number(
          metadata?.["size"] ?? metadata?.["contentLength"] ?? metadata?.["content-length"],
        );
        if (etag === meta.md5 && (!Number.isFinite(size) || size === meta.byteLength))
          return inMemory;
      }
    } catch {
      // Metadata is an optimisation only; fall through to the download check.
    }
  }
  return readChartBundle<ChartBundle>(client, uid, path, retryOptions);
}
async function writeBundle(
  client: SupabaseClient,
  uid: string,
  path: string,
  bundle: Record<string, unknown>,
): Promise<ChartBundleMeta> {
  const bytes = gzipSync(JSON.stringify(bundle));
  const objectPath = `${uid}/${path}`;
  try {
    // Every chart bundle is immutable for its revision and upserted as identical bytes,
    // so a transient Storage 502/503/fetch failure is safe to repeat. Without this a single
    // upload hiccup failed full-history verification (2026-12-14, 12-15, 12-16 runs).
    await retryIdempotentStorageUpload(
      async () => {
        const { error } = await client.storage.from(BUCKET).upload(objectPath, bytes, {
          contentType: "application/octet-stream",
          upsert: true,
        });
        if (error) throw error;
      },
      { bucket: BUCKET, objectPath, bytes: bytes.byteLength },
    );
  } catch (error) {
    throw new Error(
      `차트 캐시 저장 실패: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return bundleMeta(bytes, "written");
}
export async function publishRecentPrices(
  client: SupabaseClient,
  uid: string,
  inputFingerprint: string,
  resultDigest: string,
  ctx: ChartContext,
  readOptions?: StorageReadRetryOptions,
) {
  const identity = { inputFingerprint, resultDigest };
  if (await readChartBundle(client, uid, chartReadyPath(identity, "prices"), readOptions)) return;
  const buckets = new Map<string, Record<string, unknown>>();
  for (const row of ctx.analysis.rows) {
    const symbol = row.instrument.symbol,
      path = chartPath(identity, symbol, "120", "prices");
    const bucket = buckets.get(path) ?? {};
    bucket[symbol] = priceChart(ctx, symbol, "120");
    buckets.set(path, bucket);
  }
  // Bounded upload concurrency; no detached writes on a serverless runtime.
  const entries = [...buckets];
  for (let i = 0; i < entries.length; i += 8)
    await Promise.all(
      entries.slice(i, i + 8).map(([path, bundle]) => writeBundle(client, uid, path, bundle)),
    );
  await writeBundle(client, uid, chartReadyPath(identity, "prices"), { ready: true });
}
// Only in-flight computations are shared; completed bundles remain in existing owner paths.
const preparing = new Map<string, Promise<Record<string, ChartBundle>>>();
export async function prepareChartBucket(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  ctx: ChartContext,
  symbol: string,
  range: InstrumentChartRange,
  kind: ChartKind,
  allowUncached = false,
  cacheAlreadyChecked = false,
  readOptions?: StorageReadRetryOptions,
  reuse?: ChartBundleReuse,
) {
  const path = chartPath(identity, symbol, range, kind);
  // Keep strict warmup writes separate from best-effort on-demand writes.
  const pendingKey = `${uid}:${path}:${stableCacheJson(ctx.config)}:${ctx.operationalIndex?.version ?? ""}:${ctx.operationalIndex?.artifactSha256 ?? ""}:${allowUncached}`;
  let pending = preparing.get(pendingKey);
  if (!pending) {
    pending = prepare().finally(() => preparing.delete(pendingKey));
    preparing.set(pendingKey, pending);
  }
  const result = (await pending)[symbol];
  if (!result) throw new Error("종목 차트가 없습니다.");
  return result;

  async function prepare() {
    const symbols =
      range === "all"
        ? [symbol]
        : ctx.analysis.rows
            .filter((r) => !kind.startsWith("etf") || r.instrument.instrumentType === "ETF")
            .map((r) => r.instrument.symbol)
            .filter((s) => chartPath(identity, s, range, kind) === path);
    let existing: Record<string, ChartBundle> | null = null;
    if (!cacheAlreadyChecked) {
      if (range === "120" && reuse) {
        // Register the in-flight read before awaiting so parallel symbols in
        // the same bucket share one download; a failed read is not cached.
        let pending = reuse.recent.get(path);
        if (!pending) {
          pending = readChartBundleRaw<ChartBundle>(client, uid, path, readOptions).then(
            (raw) => {
              if (raw.meta) reuse.meta.set(path, raw.meta);
              return raw.bundle;
            },
            (error: unknown) => {
              reuse.recent.delete(path);
              throw error;
            },
          );
          reuse.recent.set(path, pending);
        }
        existing = await pending;
      } else {
        const raw = await readChartBundleRaw<ChartBundle>(client, uid, path, readOptions);
        existing = raw.bundle;
        if (raw.meta) reuse?.meta.set(path, raw.meta);
      }
    }
    // A partial legacy/corrupt bundle must not satisfy a coalesced request for another symbol.
    if (existing?.[symbol] && symbols.every((s) => existing[s])) return existing;
    const bundle: Record<string, ChartBundle> = {};
    for (const s of symbols) {
      if (kind === "prices") bundle[s] = priceChart(ctx, s, range);
      else if (kind === "etf-prices") bundle[s] = etfObservedPriceChart(ctx.dataset, s, range);
      else if (kind === "etf") {
        const chart = await buildEtfInstrumentChart(ctx.dataset, s, range, ctx.operationalIndex);
        assertEtfChartMatchesCard(chart, ctx.analysis, s);
        bundle[s] = chart;
      } else {
        // Let independent price responses and other requests progress between score batches.
        bundle[s] = await responsiveScoredChart(ctx, s, range);
      }
    }
    try {
      const meta = await writeBundle(client, uid, path, bundle);
      reuse?.meta.set(path, meta);
      if (range === "120" && reuse) {
        // A newly written bucket is verified once (metadata, or download on
        // any doubt) before other symbols reuse it from memory; otherwise a
        // stored-but-wrong bucket would pass the recent/full overlap check.
        const stored = await readStoredChartBundleVerified(
          client,
          uid,
          path,
          meta,
          bundle,
          readOptions,
        );
        if (!stored || stableCacheJson(stored) !== stableCacheJson(bundle))
          throw new Error("최근 차트 버킷 readback이 다릅니다.");
        reuse.recent.set(path, Promise.resolve(bundle));
      }
    } catch (error) {
      if (!allowUncached) throw error;
      console.warn("차트 저장 실패: 계산 결과를 먼저 반환합니다.", error);
    }
    return bundle;
  }
}
// Each completed bucket is resumable; a failed request cannot publish a partial bucket.
export async function warmRecentCharts(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  ctx: ChartContext,
  readOptions?: StorageReadRetryOptions,
  reuse?: ChartBundleReuse,
) {
  const readyPath = chartReadyPath(identity, "scored");
  const prior = await readChartBundle<{ buckets: number }>(client, uid, readyPath, readOptions);
  if (prior?.["ready"]) {
    await warmRecentEtfCharts(client, uid, identity, ctx, readOptions, reuse);
    return prior["ready"];
  }
  await publishRecentPrices(
    client,
    uid,
    identity.inputFingerprint,
    identity.resultDigest,
    ctx,
    readOptions,
  );
  const representatives = new Map<string, string>();
  for (const row of ctx.analysis.rows) {
    const symbol = row.instrument.symbol;
    representatives.set(chartPath(identity, symbol, "120", "scored"), symbol);
  }
  const symbols = [...representatives.values()];
  for (let i = 0; i < symbols.length; i += 4) {
    const results = await Promise.allSettled(
      symbols
        .slice(i, i + 4)
        .map((symbol) =>
          prepareChartBucket(
            client,
            uid,
            identity,
            ctx,
            symbol,
            "120",
            "scored",
            false,
            false,
            readOptions,
            reuse,
          ),
        ),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  const result = { buckets: representatives.size };
  await writeBundle(client, uid, readyPath, { ready: result });
  await warmRecentEtfCharts(client, uid, identity, ctx, readOptions, reuse);
  return result;
}

/** Recent-only ETF preparation; full history remains opt-in like the stock chart.
 * Publish verified observed ETF prices for the full universe before expensive historical M0.
 * A single bad M0 bundle must not starve unrelated ETF buckets. The final ready
 * marker still requires every ETF score/card parity check to pass.
 */
export async function warmRecentEtfCharts(
  client: SupabaseClient,
  uid: string,
  identity: ChartIdentity,
  ctx: ChartContext,
  readOptions?: StorageReadRetryOptions,
  reuse?: ChartBundleReuse,
) {
  const readyPath = chartReadyPath(identity, "etf");
  if (await readChartBundle(client, uid, readyPath, readOptions)) return;
  const representatives = new Map<string, string>();
  for (const row of ctx.analysis.rows) {
    if (row.instrument.instrumentType !== "ETF") continue;
    const symbol = row.instrument.symbol;
    representatives.set(chartPath(identity, symbol, "120", "etf"), symbol);
  }
  const symbols = [...representatives.values()];

  // Finish the price/volume phase independently; no M0 or peer calculations may
  // block price/volume for another ETF. The identity is revision-scoped.
  const priceReadyPath = chartReadyPath(identity, "etf-prices");
  if (!(await readChartBundle(client, uid, priceReadyPath, readOptions))) {
    for (let i = 0; i < symbols.length; i += 8) {
      const settled = await Promise.allSettled(
        symbols
          .slice(i, i + 8)
          .map((symbol) =>
            prepareChartBucket(
              client,
              uid,
              identity,
              ctx,
              symbol,
              "120",
              "etf-prices",
              false,
              false,
              readOptions,
              reuse,
            ),
          ),
      );
      const failed = settled.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
    await writeBundle(client, uid, priceReadyPath, {
      ready: { buckets: representatives.size },
    });
  }

  // Keep strict M0/card/index parity. A rejected bucket is never partially
  // uploaded, but other independently verified buckets can still be published.
  const failures: string[] = [];
  for (let i = 0; i < symbols.length; i += 4) {
    const batch = symbols.slice(i, i + 4);
    const settled = await Promise.allSettled(
      batch.map((symbol) =>
        prepareChartBucket(
          client,
          uid,
          identity,
          ctx,
          symbol,
          "120",
          "etf",
          false,
          false,
          readOptions,
          reuse,
        ),
      ),
    );
    settled.forEach((result, j) => {
      if (result.status === "rejected") {
        failures.push(
          `${batch[j]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
        );
      }
    });
  }
  if (failures.length)
    throw new Error(
      `ETF 상세 차트 ${failures.length}개 버킷 검증 실패 (나머지 버킷 및 전체 가격 차트 저장 완료): ${failures.join(" | ")}`,
    );
  await writeBundle(client, uid, readyPath, {
    ready: { buckets: representatives.size },
  });
}
