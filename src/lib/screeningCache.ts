import { storageReadBudget } from "./storageReadRetry";
import {
  currentScreeningEngineIdentity,
  assertScreeningResultTransition,
  type ScreeningEngineIdentity,
} from "./screeningEngineIdentity";
import {
  PREVIOUS_KR_INDEX_CACHE_VERSION,
  projectUnchangedIndexRows,
  verifiedKrIndexCacheCompatibility,
} from "./krIndexCacheCompatibility";
import { operationalIndexContextServer } from "./underlyingIndexDiagnostics.functions";
import {
  currentDriveGeneration,
  krResultPhase,
  drivePublicationSources,
  type DriveResultPublication,
} from "./driveResultPublication";
import {
  screeningInputIdentity,
  savedOperationalIdentity,
  type OperationalIndexIdentity,
} from "./screeningInputIdentity";
import { OPERATIONAL_INDEX_ENABLED } from "./operationalUnderlyingIndexRelease";
import { OPERATIONAL_INDEX_START } from "./operationalUnderlyingIndex";
// Load the small client RPC proxy with this module. Deferring its import until a
// cache miss leaves open tabs requesting a deleted release's JS after deployment.
// This does not call the server or load chart data until fastChart needs it.
import { getInstrumentChartServer } from "./instrumentCharts.functions";
import { type InstrumentChartRange } from "@/lib/engine/instrumentChart";
import {
  supabase,
  userId,
  ownerPath,
  readBinaryObject,
  readObject,
  writeBinaryObject,
  writeObject,
} from "@/lib/cloud";
import { gunzipJson, gzipJson } from "./cacheObjectEncoding";
import type { AnalysisResult } from "@/lib/engine/pipeline";
import { getActiveScoringConfig } from "@/lib/scoringConfigStore";
import type { AnalysisPayload, InstrumentDetailPayload } from "@/lib/marketPayload";
import { listActiveScreeningSourceFingerprints } from "@/lib/sourceRegistry";
import {
  buildDashboardSummary,
  DASHBOARD_CACHE_VERSION,
  deterministicAnalysis,
  INSTRUMENT_CACHE_VERSION,
  SCREENING_CACHE_VERSION,
  stableCacheJson,
  type DashboardSummary,
} from "@/lib/screeningCacheContract";

export { DASHBOARD_CACHE_VERSION, INSTRUMENT_CACHE_VERSION, SCREENING_CACHE_VERSION };
export type { DashboardSummary };

interface CacheMeta {
  engineIdentity?: ScreeningEngineIdentity;
  publicationId?: string | undefined;
  version: string;
  createdAt: string;
  inputFingerprint: string;
  resultDigest: string;
}

export interface ScreeningCachePayload extends CacheMeta {
  version: typeof SCREENING_CACHE_VERSION;
  payload: AnalysisPayload;
}

interface InstrumentCachePayload extends CacheMeta {
  version: typeof INSTRUMENT_CACHE_VERSION;
  symbol: string;
  detail: InstrumentDetailPayload;
}

async function sha256Text(text: string) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function analysisDigest(analysis: AnalysisResult) {
  return sha256Text(stableCacheJson(deterministicAnalysis(analysis)));
}

export async function currentInputFingerprint(
  operationalIndex?: OperationalIndexIdentity,
  drive?: DriveResultPublication,
  readVersion: string = SCREENING_CACHE_VERSION,
) {
  const [sources, config] = await Promise.all([
    listActiveScreeningSourceFingerprints(),
    Promise.resolve(getActiveScoringConfig()),
  ]);
  // Registered sources define the identity without loading the legacy CSV/parser bundle.
  const meta = sources.length ? null : (await import("./manualDataStore")).getManualDataMeta();
  const base = await sha256Text(
    stableCacheJson({
      ...screeningInputIdentity(
        sources,
        config,
        operationalIndex,
        sources.length
          ? null
          : {
              dataHash: meta?.dataHash ?? null,
              schemaHash: meta?.schemaHash ?? null,
              savedAt: meta?.savedAt ?? null,
              chars: meta?.chars ?? null,
            },
      ),
      version: readVersion,
    }),
  );
  if (!drive) return base;
  const combined = await drivePublicationSources(drive, sources, base, drive.asOfDate, drive.phase);
  return sha256Text(stableCacheJson(screeningInputIdentity(combined, config, operationalIndex)));
}

/** Storage keeps both the gzip-encoded object and the pre-migration plain one. */
async function screeningPath() {
  return ownerPath("cache/screening/latest.json");
}
async function dashboardPath() {
  return ownerPath("cache/dashboard/latest.json");
}
async function instrumentPath(symbol: string) {
  return ownerPath(`cache/instruments/${symbol.toUpperCase()}.json.gz`);
}

async function matchesDriveHead(cache: {
  engineIdentity?: ScreeningEngineIdentity | undefined;
  publicationId?: string | undefined;
  inputFingerprint: string;
  resultDigest: string;
  drivePublication?: DriveResultPublication | undefined;
}) {
  const head = await readObject<{ version?: string }>(
    await ownerPath("results/drive-screening/input-head/latest.json"),
  );
  if (cache.drivePublication || head?.version === "drive-input-head-v1")
    return currentDriveGeneration(head, cache);
  return true;
}

// Coalesce concurrent readers only. Explicit later reads still check the current publication.
const screeningReads = new Map<string, Promise<ScreeningCachePayload | null>>();
let screeningReadEpoch = 0;

export async function readScreeningCache(): Promise<ScreeningCachePayload | null> {
  const path = await screeningPath();
  const configKey = stableCacheJson(getActiveScoringConfig());
  const key = `${path}:${configKey}`;
  const existing = screeningReads.get(key);
  if (existing) return existing;
  const epoch = screeningReadEpoch;
  const pending = (async () => {
    const validated = await validateScreeningCache(await readObject<ScreeningCachePayload>(path));
    // A request started before invalidation must not repopulate the reuse cache.
    if (epoch === screeningReadEpoch) {
      sharedScreeningRead = validated
        ? { path, configKey, at: Date.now(), value: validated }
        : null;
    }
    return validated;
  })();
  screeningReads.set(key, pending);
  try {
    return await pending;
  } finally {
    if (screeningReads.get(key) === pending) screeningReads.delete(key);
  }
}

/**
 * One stock panel needs the whole shared screening result. Browsing symbols would
 * otherwise download the shared cache once per symbol, so a verified read is reused for
 * a few seconds. This is shorter than the page's own query stale time and every write of
 * the shared cache through this module drops the entry immediately.
 */
const SHARED_SCREENING_READ_TTL_MS = 45_000;
let sharedScreeningRead: {
  path: string;
  configKey: string;
  at: number;
  value: ScreeningCachePayload;
} | null = null;

/** Drops the short-lived reuse entry after this process writes the shared cache. */
export function invalidateSharedScreeningCache() {
  sharedScreeningRead = null;
  screeningReadEpoch++;
  screeningReads.clear();
}

/** A validated shared-cache read that a browsing session can reuse for a few seconds. */
export async function readSharedScreeningCache(): Promise<ScreeningCachePayload | null> {
  const path = await screeningPath();
  const remembered = sharedScreeningRead;
  if (
    remembered &&
    remembered.path === path &&
    remembered.configKey === stableCacheJson(getActiveScoringConfig()) &&
    Date.now() - remembered.at < SHARED_SCREENING_READ_TTL_MS
  )
    return remembered.value;
  return readScreeningCache();
}

async function validateScreeningCache(
  cached: ScreeningCachePayload | null,
): Promise<ScreeningCachePayload | null> {
  if (!cached || cached.version !== SCREENING_CACHE_VERSION) return null;
  const drive = cached.payload.source?.drivePublication;
  const [expectedInput, headMatches] = await Promise.all([
    currentInputFingerprint(savedOperationalIdentity(cached.payload.analysis), drive),
    matchesDriveHead({ ...cached, drivePublication: drive }),
  ]);
  if (
    drive &&
    (drive.asOfDate !== cached.payload.analysis.asOfDate ||
      drive.phase !== krResultPhase(cached.payload.analysis))
  )
    return null;
  if (cached.inputFingerprint !== expectedInput || !headMatches) return null;
  const digest = await analysisDigest(cached.payload.analysis);
  return digest === cached.resultDigest ? cached : null;
}

async function readPreviousKrIndexDashboard(
  cached: (CacheMeta & { payload: AnalysisPayload }) | null,
): Promise<DashboardSummary | null> {
  if (
    !cached ||
    cached.version !== PREVIOUS_KR_INDEX_CACHE_VERSION ||
    cached.payload?.source?.drivePublication
  )
    return null;
  const scope = await verifiedKrIndexCacheCompatibility();
  if (!scope) return null;
  const head = await readObject<unknown>(
    await ownerPath("results/drive-screening/input-head/latest.json"),
  );
  if (head !== null) return null; // This narrow bridge deliberately does not support Drive publications.
  const analysis = cached.payload.analysis;
  if (!analysis || !Number.isFinite(Date.parse(analysis.calculatedAt))) return null;
  const expected = await currentInputFingerprint(
    savedOperationalIdentity(analysis),
    undefined,
    PREVIOUS_KR_INDEX_CACHE_VERSION,
  );
  if (
    cached.inputFingerprint !== expected ||
    (await analysisDigest(analysis)) !== cached.resultDigest
  )
    return null;
  const projection = scope.excludedSymbols.length
    ? projectUnchangedIndexRows(analysis, scope.excludedSymbols, scope.latestMemberships)
    : null;
  const visible = projection?.analysis ?? analysis;
  const projected = buildDashboardSummary(
    visible,
    cached.inputFingerprint,
    cached.resultDigest,
    cached.createdAt,
  );
  // Projection schema is current, but the calculation remains explicitly the original saved one.
  projected.savedResultCompatibility = {
    version: cached.version,
    ...(projection
      ? { excludedSymbols: projection.hiddenSymbols, referenceDate: scope.referenceDate }
      : {}),
  };
  return projected; // Never repair/persist this read-only projection.
}

export async function readDashboardCache(): Promise<DashboardSummary | null> {
  const path = await dashboardPath();
  const cached = await readObject<DashboardSummary>(path);
  if (
    cached?.version === DASHBOARD_CACHE_VERSION &&
    (!cached.drivePublication ||
      (cached.drivePublication.asOfDate === cached.asOfDate &&
        cached.drivePublication.phase === krResultPhase(cached)))
  ) {
    const [expectedInput, headMatches] = await Promise.all([
      currentInputFingerprint(savedOperationalIdentity(cached), cached.drivePublication),
      matchesDriveHead(cached),
    ]);
    if (cached.inputFingerprint === expectedInput && headMatches) return cached;
  }

  // The dashboard is only a projection. A missing/stale summary must not trigger
  // another engine run when the shared screening result is already valid.
  // readScreeningCache checks version, active inputs and the full result digest.
  const stored = await readObject<ScreeningCachePayload>(await screeningPath());
  const screening = await validateScreeningCache(stored);
  if (!screening) return readPreviousKrIndexDashboard(stored);
  const recovered = buildDashboardSummary(
    screening.payload.analysis,
    screening.inputFingerprint,
    screening.resultDigest,
    screening.createdAt,
  );
  if (screening.engineIdentity) recovered.engineIdentity = screening.engineIdentity;
  if (screening.payload.source?.drivePublication) {
    recovered.drivePublication = screening.payload.source.drivePublication;
    if (screening.publicationId) recovered.publicationId = screening.publicationId;
    return recovered; // Read-only projection cannot overwrite a newer publication.
  }
  // Rendering must not depend on the repair upload (or a CDN read-after-write).
  void writeObject(path, recovered).catch((error: unknown) => {
    console.warn("대시보드 요약 캐시 복원 저장 실패", error);
  });
  return recovered;
}

export async function buildAndPersistScreeningCaches(): Promise<{
  screening: ScreeningCachePayload;
  dashboard: DashboardSummary;
}> {
  const [
    { ensureManualDataset },
    { computeLocalAnalysis },
    { buildSnapshot, hydrateSnapshots, saveSnapshot },
  ] = await Promise.all([
    import("./manualDataStore"),
    import("./localAnalysis"),
    import("./screeningHistory"),
  ]);
  const parsed = await ensureManualDataset();
  const previous = await readObject<ScreeningCachePayload>(await screeningPath());
  // No local provider is available. Fail before engine/snapshot/cache writes, including after rollback.
  if (previous?.payload?.analysis && savedOperationalIdentity(previous.payload.analysis))
    throw new Error("운영 MA60 자료는 서버 스크리닝에서만 계산·저장할 수 있습니다.");
  if (OPERATIONAL_INDEX_ENABLED && (parsed?.dataset.asOfDate ?? "") >= OPERATIONAL_INDEX_START) {
    const { data, error } = await supabase.auth.getSession();
    if (error || !data.session) throw new Error("로그인이 필요합니다.");
    const context = await operationalIndexContextServer({
      data: {
        accessToken: data.session.access_token,
        asOfDate: parsed!.dataset.asOfDate,
      },
    });
    if (context.operational)
      throw new Error("운영 MA60 자료는 서버 스크리닝에서만 계산·저장할 수 있습니다.");
  }
  const inputFingerprint = await currentInputFingerprint();
  const payload = computeLocalAnalysis();
  if (!("analysis" in payload) || payload.analysis === null)
    throw new Error("스크리닝 분석 결과를 만들지 못했습니다.");
  const resultDigest = await analysisDigest(payload.analysis);
  if (
    previous?.version === SCREENING_CACHE_VERSION &&
    (!previous.payload?.analysis ||
      (await analysisDigest(previous.payload.analysis)) !== previous.resultDigest)
  )
    throw new Error("Existing screening cache content does not match its result digest");
  assertScreeningResultTransition(
    previous ? { ...previous, asOfDate: previous.payload?.analysis?.asOfDate } : null,
    {
      version: SCREENING_CACHE_VERSION,
      inputFingerprint,
      resultDigest,
      engineIdentity: currentScreeningEngineIdentity,
      asOfDate: payload.analysis.asOfDate,
    },
  );

  const screening: ScreeningCachePayload = {
    engineIdentity: { ...currentScreeningEngineIdentity },
    version: SCREENING_CACHE_VERSION,
    createdAt: new Date().toISOString(),
    inputFingerprint,
    resultDigest,
    payload,
  };
  try {
    await hydrateSnapshots();
    await saveSnapshot(buildSnapshot(payload.analysis));
  } catch {
    // 이력 저장 실패가 V8 스크리닝 결과 생성을 막지 않게 한다.
  }
  const dashboard = buildDashboardSummary(payload.analysis, inputFingerprint, resultDigest);
  if (screening.engineIdentity) dashboard.engineIdentity = screening.engineIdentity;
  await Promise.all([
    writeObject(await screeningPath(), screening),
    writeObject(await dashboardPath(), dashboard),
  ]);
  // A stock panel opened right after this build must not read the superseded entry.
  invalidateSharedScreeningCache();
  const roundTrip = await readObject<ScreeningCachePayload>(await screeningPath());
  if (!roundTrip || (await analysisDigest(roundTrip.payload.analysis)) !== resultDigest)
    throw new Error("스크리닝 cache 저장 후 digest 검증에 실패했습니다.");
  return { screening, dashboard };
}

export async function getOrBuildScreeningPayload(): Promise<AnalysisPayload> {
  const cached = await readScreeningCache();
  if (cached) return cached.payload;
  throw new Error("저장된 스크리닝 결과가 없습니다. 데이터 관리에서 게시 상태를 확인해 주세요.");
}

export async function getOrBuildDashboardSummary(): Promise<DashboardSummary> {
  const cached = await readDashboardCache();
  if (cached) return cached;
  throw new Error("저장된 요약 결과가 없습니다. 데이터 관리에서 게시 상태를 확인해 주세요.");
}

export async function getCachedInstrumentDetail(symbol: string): Promise<InstrumentDetailPayload> {
  const normalized = symbol.trim().toUpperCase();
  // Browsing several symbols reuses one verified shared-cache read (see readSharedScreeningCache).
  const screening = await readSharedScreeningCache();
  if (!screening)
    throw new Error(
      "저장된 스크리닝 결과를 확인할 수 없습니다. 데이터 관리에서 게시 상태를 확인해 주세요.",
    );
  const shared = screening;
  const row =
    shared.payload.analysis.rows.find((item) => item.instrument.symbol === normalized) ?? null;
  if (!row)
    return {
      source: shared.payload.source,
      asOfDate: shared.payload.analysis.asOfDate,
      dataProvider: shared.payload.analysis.dataProvider,
      dataVersion: shared.payload.analysis.dataVersion,
      strategyVersion: shared.payload.analysis.strategyVersion,
      notes: shared.payload.analysis.notes,
      isLive: shared.payload.analysis.isLive,
      marketGateStatus: shared.payload.analysis.marketGate.status,
      row: null,
      chart: [],
      history: [],
    };

  const path = await instrumentPath(normalized);
  const compressed = await readBinaryObject(path);
  if (compressed) {
    try {
      const cached = await gunzipJson<InstrumentCachePayload>(compressed);
      if (
        cached.version === INSTRUMENT_CACHE_VERSION &&
        cached.inputFingerprint === shared.inputFingerprint &&
        cached.resultDigest === shared.resultDigest &&
        cached.symbol === normalized
      )
        return cached.detail;
    } catch {
      // 손상/구버전 cache는 아래에서 재생성한다.
    }
  }

  const [{ ensureManualDataset }, { historicalSectorDataset }, { chartSeries, scoreHistory }] =
    await Promise.all([
      import("./manualDataStore"),
      import("./engine/historicalInstrumentScore"),
      import("./engine/pipeline"),
    ]);
  const parsed = await ensureManualDataset();
  if (!parsed) throw new Error("종목 상세 차트를 만들 원천 시세가 없습니다.");
  const targetDataset = historicalSectorDataset(parsed.dataset);
  const config = getActiveScoringConfig();
  const analysis = shared.payload.analysis;
  const detail: InstrumentDetailPayload = {
    source: shared.payload.source,
    asOfDate: analysis.asOfDate,
    dataProvider: analysis.dataProvider,
    dataVersion: analysis.dataVersion,
    strategyVersion: analysis.strategyVersion,
    notes: analysis.notes,
    isLive: analysis.isLive,
    marketGateStatus: analysis.marketGate.status,
    row,
    chart: chartSeries(targetDataset, normalized, Infinity, config),
    history: scoreHistory(targetDataset, normalized, 60, config),
  };
  const cache: InstrumentCachePayload = {
    version: INSTRUMENT_CACHE_VERSION,
    createdAt: new Date().toISOString(),
    inputFingerprint: shared.inputFingerprint,
    resultDigest: shared.resultDigest,
    symbol: normalized,
    detail,
  };
  await writeBinaryObject(path, await gzipJson(cache));
  return detail;
}

export { FAST_CHART_VERSION as INSTRUMENT_CHART_VERSION } from "./instrumentChartContract";
export { ETF_CHART_VERSION as ETF_INSTRUMENT_CHART_VERSION } from "./instrumentChartContract";
import {
  chartPath,
  assertChartMatchesCard,
  assertEtfChartMatchesCard,
  type ChartKind,
} from "./instrumentChartContract";
import type {
  PreparedChart,
  PriceChart,
  EtfPriceChart,
  ChartBundle,
} from "./instrumentChartStore.server";
import type { EtfInstrumentChartBundle } from "./engine/etfInstrumentChart";
// Deduplicate only concurrent metadata reads. Recheck sources on later requests, even
// when the caller still holds the same analysis object after a source refresh.
const identities = new WeakMap<
  AnalysisPayload,
  Map<string, Promise<{ inputFingerprint: string; resultDigest: string }>>
>();
const chartDigests = new WeakMap<AnalysisPayload, Promise<string>>();
async function chartIdentity(payload: AnalysisPayload, uid: string, configKey: string) {
  const key = `${uid}:${configKey}`;
  let values = identities.get(payload);
  if (!values) {
    values = new Map();
    identities.set(payload, values);
  }
  let pending = values.get(key);
  if (!pending) {
    let digest = chartDigests.get(payload);
    if (!digest) {
      digest = analysisDigest(payload.analysis);
      chartDigests.set(payload, digest);
      void digest.catch(() => chartDigests.delete(payload));
    }
    pending = Promise.all([
      currentInputFingerprint(
        savedOperationalIdentity(payload.analysis),
        payload.source?.drivePublication,
      ),
      digest,
    ])
      .then(([inputFingerprint, resultDigest]) => ({ inputFingerprint, resultDigest }))
      .finally(() => values!.delete(key));
    values.set(key, pending);
  }
  return pending;
}
async function fastChart(
  symbol: string,
  range: InstrumentChartRange,
  payload: AnalysisPayload,
  kind: ChartKind,
) {
  const normalized = symbol.trim().toUpperCase();
  const uid = await userId();
  const config = getActiveScoringConfig();
  const configKey = stableCacheJson(config);
  const identity = await chartIdentity(payload, uid, configKey);
  const assertCurrentRequest = async () => {
    if (uid !== (await userId())) throw new Error("로그인 계정이 변경됐습니다. 새로고침해 주세요.");
    if (configKey !== stableCacheJson(getActiveScoringConfig()))
      throw new Error("점수 설정이 변경됐습니다. 새로고침해 주세요.");
  };
  await assertCurrentRequest();
  const path = `${uid}/${chartPath(identity, normalized, range, kind)}`;
  let data: ChartBundle | undefined;
  try {
    const bytes = await readBinaryObject(path, storageReadBudget(3_000));
    if (bytes) data = (await gunzipJson<Record<string, ChartBundle>>(bytes))[normalized];
  } catch (error) {
    console.warn("차트 캐시 읽기 실패: 서버에서 재시도합니다.", error);
  }
  if (!data) {
    const { data: session, error } = await supabase.auth.getSession();
    if (error || !session.session) throw new Error("로그인이 필요합니다.");
    await assertCurrentRequest();
    data = await getInstrumentChartServer({
      signal: AbortSignal.timeout(15_000),
      data: {
        ...identity,
        accessToken: session.session.access_token,
        config,
        symbol: normalized,
        range,
        kind,
      },
    });
  }
  await assertCurrentRequest();
  if (kind === "scored")
    assertChartMatchesCard((data as PreparedChart).chart, payload.analysis, normalized);
  if (kind === "etf")
    assertEtfChartMatchesCard(data as EtfInstrumentChartBundle, payload.analysis, normalized);
  return data;
}
export async function getCachedInstrumentChart(
  symbol: string,
  range: InstrumentChartRange,
  payload: AnalysisPayload,
): Promise<PreparedChart> {
  return (await fastChart(symbol, range, payload, "scored")) as PreparedChart;
}
export async function getCachedInstrumentPrices(
  symbol: string,
  range: InstrumentChartRange,
  payload: AnalysisPayload,
): Promise<PriceChart> {
  return (await fastChart(symbol, range, payload, "prices")) as PriceChart;
}

export async function getCachedEtfInstrumentChart(
  symbol: string,
  range: InstrumentChartRange,
  payload: AnalysisPayload,
): Promise<EtfInstrumentChartBundle> {
  return (await fastChart(symbol, range, payload, "etf")) as EtfInstrumentChartBundle;
}

export async function getCachedEtfInstrumentPrices(
  symbol: string,
  range: InstrumentChartRange,
  payload: AnalysisPayload,
): Promise<EtfPriceChart> {
  return (await fastChart(symbol, range, payload, "etf-prices")) as EtfPriceChart;
}
