import {
  readChartPreparationStatus,
  readChartPreparationStatusLightweight,
} from "./chartPreparation.server";
import {
  storageReadBudget,
  storageBudgetFetch,
  type StorageReadRetryOptions,
} from "./storageReadRetry";
import { currentDriveGeneration, type DriveResultPublication } from "./driveResultPublication";
import { createHash } from "node:crypto";
import { loadOperationalIndex } from "./operationalUnderlyingIndex.server";
import { savedOperationalIdentity } from "./screeningInputIdentity";
import { createServerFn } from "@tanstack/react-start";
import { createClient } from "@supabase/supabase-js";
import { downloadFreshObject } from "./freshStorage";
import { readFreshPointerOnce } from "./freshPointerCache";
import { readFreshCacheObject } from "./cacheObjectStorage";
import { mergeScoringConfig } from "./engine/scoring";
import { parseManualMarketDataWithReferences as parseManualMarketData } from "./krxReviewReferenceParser";
import { stableCacheJson, deterministicAnalysis } from "./screeningCacheContract";
import { loadActiveSources, inputFingerprint } from "./screeningSources.server";
import {
  restoreChartContext,
  cachedChartContext,
  primeChartContext,
  prepareChartBucket,
  warmRecentCharts,
  readChartBundle,
  type ChartContext,
  type PreparedChart,
  type PriceChart,
  type ChartBundle,
} from "./instrumentChartStore.server";
import {
  chartReadyPath,
  chartPath,
  type ChartIdentity,
  type ChartKind,
} from "./instrumentChartContract";
import type { InstrumentChartRange } from "./engine/instrumentChart";
import type { AnalysisResult } from "./engine/pipeline";
interface Input extends ChartIdentity {
  accessToken: string;
  config?: unknown;
  symbol?: string;
  range?: InstrumentChartRange;
  kind?: ChartKind;
}
function validate(input: Input): Input {
  if (!input || typeof input.accessToken !== "string" || input.accessToken.length < 20)
    throw new Error("로그인이 필요합니다.");
  if (!/^[a-f0-9]{64}$/.test(input.inputFingerprint) || !/^[a-f0-9]{64}$/.test(input.resultDigest))
    throw new Error("Invalid chart revision");
  return input;
}
async function authClient(input: Input, budget: StorageReadRetryOptions) {
  const client = createClient(
    import.meta.env["VITE_SUPABASE_URL"] || "https://ahbvrtugugwnbrfnbxzp.supabase.co",
    import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"] ||
      "sb_publishable_j1o5NMjbXz7UA1CsbCj1dA_hiMBgBlE",
    {
      global: {
        headers: { Authorization: `Bearer ${input.accessToken}` },
        fetch: storageBudgetFetch(budget),
      },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    },
  );
  const { data, error } = await client.auth.getUser(input.accessToken);
  if (error || !data.user) throw new Error("로그인 세션을 확인해 주세요.");
  return { client, uid: data.user.id };
}
async function session(input: Input, budget: StorageReadRetryOptions) {
  const { client, uid } = await authClient(input, budget);
  // 포인터는 CDN을 우회해 읽으므로 종목 상세 한 번에 같은 1MB대 객체를 여러 번 받는다.
  // 짧은 TTL·동시 요청 합치기로 uncached egress를 줄인다(게시 직후 최대 75초 지연 가능).
  const saved = await readFreshPointerOnce(`${uid}:hard:cache/screening/latest.json`, () =>
    readFreshCacheObject<{
      publicationId?: string;
      inputFingerprint: string;
      resultDigest: string;
      payload: { analysis: AnalysisResult; source?: { drivePublication?: DriveResultPublication } };
    }>(client, "cloudtrend-data", `${uid}/cache/screening/latest.json`).catch((error: unknown) => {
      throw new Error(
        `스크리닝 결과 조회 실패: ${error instanceof Error ? error.message : String(error)}`,
      );
    }),
  );
  if (!saved) throw new Error("스크리닝 결과 조회 실패: 저장된 결과가 없습니다.");
  if (
    saved.inputFingerprint !== input.inputFingerprint ||
    saved.resultDigest !== input.resultDigest
  )
    throw new Error("스크리닝 자료가 변경됐습니다. 페이지를 새로고침해 주세요.");
  const head = await readFreshPointerOnce<{ version?: string } | null>(
    `${uid}:hard:results/drive-screening/input-head`,
    () =>
      downloadFreshObject(
        client,
        "cloudtrend-data",
        `${uid}/results/drive-screening/input-head/latest.json`,
      ).then(async ({ data: headBlob, error: headError }) => {
        if (
          headError &&
          String(headError.statusCode) !== "404" &&
          !/object not found/i.test(headError.message)
        )
          throw new Error(headError.message);
        return headBlob ? (JSON.parse(await headBlob.text()) as { version?: string }) : null;
      }),
  );
  if (
    (saved.payload.source?.drivePublication || head?.version === "drive-input-head-v1") &&
    !currentDriveGeneration(head, {
      ...saved,
      drivePublication: saved.payload.source?.drivePublication,
    })
  )
    throw new Error("스크리닝이 게시 중입니다. 잠시 후 새로고침해 주세요.");
  savedOperationalIdentity(saved.payload.analysis);
  if (
    createHash("sha256")
      .update(stableCacheJson(deterministicAnalysis(saved.payload.analysis)))
      .digest("hex") !== saved.resultDigest
  )
    throw new Error("저장된 스크리닝 결과 digest가 다릅니다.");
  return {
    client,
    uid,
    analysis: saved.payload.analysis,
    drivePublication: saved.payload.source?.drivePublication,
  };
}
const contexts = new Map<string, Promise<ChartContext>>();
async function context(input: Input, ctx: Awaited<ReturnType<typeof session>>) {
  const config = mergeScoringConfig(input.config),
    cached = cachedChartContext(ctx.uid, input);
  if (cached && stableCacheJson(cached.config) === stableCacheJson(config)) return cached;
  const key = `${ctx.uid}:${input.inputFingerprint}:${input.resultDigest}:${stableCacheJson(config)}`;
  const existing = contexts.get(key);
  if (existing) return existing;
  const pending = (async (): Promise<ChartContext> => {
    // 라이브 차트 요청은 저장된 스크리닝 캐시와 게시된 차트 번들만 읽는다. 여기서 원천 CSV
    // 세트(활성 52개, 약 315MiB)를 통째로 내려받던 폴백은 Drive 게시본에도, 구세대 화면에도
    // 기본으로 열리지 않는다. 차트는 게시 실행기가 cache/charts/에 미리 준비한다.
    if (ctx.drivePublication || process.env["CLOUDTREND_LEGACY_CSV_SCREENING"] !== "1")
      throw new Error(
        ctx.drivePublication
          ? "이 Drive 결과의 상세 차트가 아직 준비되지 않았습니다. 실행기의 차트 준비를 마친 뒤 새로고침해 주세요."
          : "이 결과의 상세 차트가 게시되지 않았습니다. 실행기에서 최신 결과를 다시 게시해 주세요.",
      );
    // 명시적으로 옵트인한 로컬·복구 화면에서만 구세대 CSV 원천으로 컨텍스트를 복원한다.
    const { sources, texts } = await loadActiveSources(ctx.client, ctx.uid, 3);
    if (
      inputFingerprint(sources, config, savedOperationalIdentity(ctx.analysis)) !==
      input.inputFingerprint
    )
      throw new Error("원천자료 또는 점수 설정이 변경됐습니다. 새로고침해 주세요.");
    const parsed = parseManualMarketData(texts);
    const result = restoreChartContext(parsed.dataset, ctx.analysis, config, input.resultDigest);
    const metadata = savedOperationalIdentity(ctx.analysis);
    if (metadata) {
      const provider = await loadOperationalIndex(
        ctx.client,
        ctx.uid,
        parsed.dataset,
        new Date().toISOString(),
        false,
        metadata,
      );
      if (
        !provider ||
        provider.version !== metadata.version ||
        provider.artifactSha256 !== metadata.artifactSha256 ||
        provider.asOfDate !== metadata.asOfDate
      )
        throw new Error("저장된 스크리닝과 MA60 자료 버전이 다릅니다.");
      result.operationalIndex = provider;
    }
    primeChartContext(ctx.uid, input.inputFingerprint, input.resultDigest, result);
    return result;
  })().finally(() => contexts.delete(key));
  contexts.set(key, pending);
  return pending;
}
const warming = new Map<string, Promise<{ buckets: number }>>();
export const warmInstrumentChartsServer = createServerFn({ method: "POST" })
  .inputValidator(validate)
  .handler(async ({ data }) => {
    const budget = storageReadBudget(30_000);
    const ctx = await session(data, budget),
      key = `${ctx.uid}:${data.inputFingerprint}:${data.resultDigest}:${stableCacheJson(mergeScoringConfig(data.config))}`;
    const ready = await readChartBundle<{ buckets: number }>(
      ctx.client,
      ctx.uid,
      chartReadyPath(data, "scored"),
      budget,
    );
    const etfReady = await readChartBundle<{ buckets: number }>(
      ctx.client,
      ctx.uid,
      chartReadyPath(data, "etf"),
      budget,
    );
    if (ready?.["ready"] && etfReady?.["ready"]) return ready["ready"];
    const existing = warming.get(key);
    if (existing) return existing;
    const promise = (async () => {
      const ready = await context(data, ctx);
      return await warmRecentCharts(ctx.client, ctx.uid, data, ready, budget);
    })().finally(() => warming.delete(key));
    warming.set(key, promise);
    return await promise;
  });
export const getInstrumentChartServer = createServerFn({ method: "POST" })
  .inputValidator(validate)
  .handler(async ({ data }) => getInstrumentChartForSession(data));

export async function getInstrumentChartForSession(data: Input) {
  validate(data);
  const symbol = String(data.symbol ?? "")
    .trim()
    .toUpperCase();
  if (data.range !== "120" && data.range !== "all") throw new Error("Invalid range");
  if (
    data.kind !== "prices" &&
    data.kind !== "scored" &&
    data.kind !== "etf" &&
    data.kind !== "etf-prices"
  )
    throw new Error("Invalid chart kind");
  const budget = storageReadBudget();
  const path = chartPath(data, symbol, data.range, data.kind),
    ctx = await session(data, budget);
  if (
    data.kind.startsWith("etf") &&
    !ctx.analysis.rows.some(
      (row) => row.instrument.symbol === symbol && row.instrument.instrumentType === "ETF",
    )
  )
    throw new Error("분석 결과에 없는 ETF입니다.");
  const cached = await readChartBundle<ChartBundle>(ctx.client, ctx.uid, path, budget);
  if (cached?.[symbol]) return cached[symbol]!;

  // All 120-day price caches were already written at publication, including
  // ETFs. Recover their exact positive-close observations when a later ETF
  // M0 parity rejection prevented its separate ETF price cache from warming.
  // Never reuse a score, cross-revision cache, or full-history substitute.
  if (data.kind === "etf-prices" && data.range === "120") {
    const prior = await readChartBundle<PriceChart>(
      ctx.client,
      ctx.uid,
      chartPath(data, symbol, "120", "prices"),
      budget,
    );
    const prices = prior?.[symbol];
    if (
      prices &&
      Array.isArray(prices.chart) &&
      prices.chart.length > 0 &&
      prices.chart.every(
        (point) =>
          /^\d{4}-\d{2}-\d{2}$/.test(point.tradeDate) &&
          point.tradeDate <= ctx.analysis.asOfDate &&
          typeof point.close === "number" &&
          Number.isFinite(point.close) &&
          point.close > 0,
      )
    )
      return prices;
  }
  return await prepareChartBucket(
    ctx.client,
    ctx.uid,
    data,
    await context(data, ctx),
    symbol,
    data.range,
    data.kind,
    true,
    true,
    budget,
  );
}

export const getChartPreparationStatusServer = createServerFn({ method: "POST" })
  .inputValidator(validate)
  .handler(async ({ data }) => {
    const budget = storageReadBudget();
    // Polling must not download the ~1.5MB screening pointer every minute.
    // The status object is owner+revision scoped and carries its own expected
    // counts; only legacy publications without one fall back to the full
    // session check below.
    const { client, uid } = await authClient(data, budget);
    const lightweight = await readChartPreparationStatusLightweight(client, uid, data, budget);
    if (lightweight) return lightweight;
    const ctx = await session(data, budget);
    return readChartPreparationStatus(
      ctx.client,
      ctx.uid,
      data,
      {
        stocks: ctx.analysis.rows.filter((row) => row.instrument.instrumentType !== "ETF").length,
        etfs: ctx.analysis.rows.filter((row) => row.instrument.instrumentType === "ETF").length,
      },
      budget,
    );
  });
