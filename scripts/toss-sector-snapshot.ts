/**
 * 토스 전체 섹터 스냅샷 수집 (섹터 메뉴 대안 A, PR1).
 *
 * 원칙:
 * - 스크리닝 614개와 기존 sectorRotation 점수와 완전히 분리된 표시 전용 경로다.
 *   이 모듈은 스크리닝 입력·점수·다이제스트에 어떤 값도 공급하지 않는다.
 * - 기본 비활성이다. 활성화(enabled=true)는 정기 수집기 쪽에서 검토 후에만 한다.
 * - 결측은 0으로 채우지 않고 null로 남긴다. 랭킹 changeRate의 0은 "데이터 없음"일 수
 *   있어 상세 조회로 구분하고, 그래도 확인되지 않으면 null이다.
 * - tradingAmount는 duration 누적값이고 marketCapitalization은 중복 소속이 가능하므로
 *   합계·점유율 같은 파생값을 만들지 않는다.
 * - 수집 실패가 정기 스크리닝 게시를 막지 않도록 진입점은 예외를 던지지 않고
 *   DISABLED / COLLECTED / FAILED 결과로 돌려준다.
 *
 * 실호출 검증은 아직 하지 않았다(키 없음). 응답 봉투(envelope) 형태는 명세 필드명
 * 기준으로 방어적으로 파싱하며, 원본 응답을 스냅샷 raw에 그대로 보존해 첫 실호출에서
 * 파서를 대조·수정할 수 있게 한다.
 */

export const TOSS_SECTOR_DURATIONS = ["1d", "1w", "1mo", "3mo", "6mo", "1y"] as const;
export type TossSectorDuration = (typeof TOSS_SECTOR_DURATIONS)[number];

export const TOSS_SECTOR_RANKING_TYPES = ["TOP_GAINERS", "MARKET_TRADING_AMOUNT"] as const;
export type TossSectorRankingType = (typeof TOSS_SECTOR_RANKING_TYPES)[number];

/**
 * 수집 역할 (MSG-135 보완 1).
 * - confirmed: 20:10 확정 수집. 가상지수 누적은 이 역할로 기준일당 1회만 한다.
 * - correction: 08:15 보정·재확인 수집. 같은 기준일의 확정 스냅샷 값을 보정할 수만
 *   있고, 가상지수 누적 포인트를 새로 만들지 않는다.
 */
export type TossSectorCollectionRole = "confirmed" | "correction";

export interface TossSectorMasterEntry {
  sectorId: string;
  name: string;
  depth: number;
  parentSectorId: string | null;
}

export interface TossSectorRankingEntry {
  sectorId: string;
  changeRate: number | null;
  tradingAmount: number | null;
  marketCapitalization: number | null;
}

export type TossSectorDurationValues = Record<TossSectorDuration, number | null>;

export interface TossSectorSnapshotSector {
  sectorId: string;
  name: string;
  depth: number;
  parentSectorId: string | null;
  /** duration별 등락률(%). 결측은 null이며 0으로 채우지 않는다. */
  changeRates: TossSectorDurationValues;
  /** duration 누적 거래대금. 상세 보완 섹터는 원천이 없어 null이다. */
  tradingAmounts: TossSectorDurationValues;
  /** duration별 랭킹 응답의 시가총액. 중복 소속 가능해 합계·점유율을 만들지 않는다. */
  marketCapitalizations: TossSectorDurationValues;
  /** 등락률을 어느 원천에서 확정했는지. null이면 미확정(결측)이다. */
  changeRateSource: "ranking" | "detail" | null;
}

/**
 * 거래일 캘린더 근거 (MSG-135 보완 2).
 * 주간 거래대금 분모는 ÷5 고정으로 가정하지 않는다. 1w 누적 구간에 실제로 들어간
 * 거래일 수와 그 날짜, 근거 출처를 스냅샷에 남기고, 모르면 null로 둔다.
 */
export interface TossSectorTradingCalendarEvidence {
  /** 1w 누적 구간에 포함된 실제 거래일 수. 휴장일이 있으면 5보다 작다. */
  weeklyWindowTradingDays: number | null;
  /** 1w 누적 구간에 포함된 거래일 날짜(YYYY-MM-DD) 목록. */
  weeklyWindowTradingDates: string[] | null;
  /** 캘린더 근거 출처 식별자(예: 수집기가 쓰는 거래일 캘린더 이름). */
  calendarSource: string | null;
}

export interface TossSectorSnapshot {
  schemaVersion: 1;
  kind: "toss-sector-snapshot";
  /** 기준일 YYYY-MM-DD. 가상지수 누적의 중복 방지 키다. */
  asOfDate: string;
  /** 수집 시각 ISO 8601. */
  collectedAt: string;
  collectionRole: TossSectorCollectionRole;
  marketCountry: "KR";
  /** 일부 랭킹·상세 호출이 실패해 결측이 남았으면 false. */
  complete: boolean;
  sectors: TossSectorSnapshotSector[];
  tradingCalendar: TossSectorTradingCalendarEvidence;
  warnings: string[];
  /** 원본 응답 보존. screening 번들과 분리된 별도 파일로 저장한다. */
  raw: {
    master: unknown;
    rankings: { type: TossSectorRankingType; duration: TossSectorDuration; response: unknown }[];
    details: { sectorId: string; response: unknown }[];
  };
}

export type TossSectorFetchJson = (path: string) => Promise<unknown>;

export type TossSectorCollectionResult =
  | { status: "DISABLED" }
  | { status: "COLLECTED"; snapshot: TossSectorSnapshot }
  | { status: "FAILED"; error: string };

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asId(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * 응답 봉투에서 배열을 꺼낸다. 실호출 전이라 알려진 후보 키를 순서대로 확인하고,
 * 배열 자체가 오면 그대로 쓴다. 찾지 못하면 null(파싱 실패로 취급).
 */
function extractArray(response: unknown, candidateKeys: string[]): unknown[] | null {
  if (Array.isArray(response)) return response;
  if (!isRecord(response)) return null;
  for (const key of candidateKeys) {
    const value = response[key];
    if (Array.isArray(value)) return value;
    if (isRecord(value)) {
      const nested = extractArray(value, candidateKeys);
      if (nested) return nested;
    }
  }
  return null;
}

export function parseTossSectorMaster(response: unknown): TossSectorMasterEntry[] {
  const rows = extractArray(response, ["sectors", "result", "data", "items"]);
  if (!rows) throw new Error("sector master response has no sector array");
  const entries: TossSectorMasterEntry[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const sectorId = asId(row["sectorId"] ?? row["id"]);
    const name = typeof row["name"] === "string" ? row["name"] : null;
    const depth = asFiniteNumber(row["depth"]);
    if (!sectorId || !name || depth === null || !Number.isInteger(depth) || depth < 0) continue;
    entries.push({
      sectorId,
      name,
      depth,
      parentSectorId: asId(row["parentSectorId"]),
    });
  }
  if (!entries.length) throw new Error("sector master response has no usable sectors");
  return entries;
}

export function parseTossSectorRankings(response: unknown): TossSectorRankingEntry[] {
  const rows = extractArray(response, ["rankings", "sectors", "result", "data", "items"]);
  if (!rows) throw new Error("sector rankings response has no ranking array");
  const entries: TossSectorRankingEntry[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const sectorId = asId(row["sectorId"] ?? row["id"]);
    if (!sectorId) continue;
    entries.push({
      sectorId,
      changeRate: asFiniteNumber(row["changeRate"]),
      tradingAmount: asFiniteNumber(row["tradingAmount"]),
      marketCapitalization: asFiniteNumber(row["marketCapitalization"]),
    });
  }
  return entries;
}

/**
 * 섹터 상세의 등락률 6종을 파싱한다. 상세에는 거래대금·시총이 없다.
 * 실호출 전이라 객체형(changeRates: {"1d": ...})과 배열형
 * ([{duration, changeRate}])을 모두 받아들인다.
 */
export function parseTossSectorDetailChangeRates(
  response: unknown,
): Partial<Record<TossSectorDuration, number | null>> {
  const body = isRecord(response)
    ? isRecord(response["result"])
      ? response["result"]
      : isRecord(response["data"])
        ? response["data"]
        : response
    : null;
  if (!body) throw new Error("sector detail response is not an object");
  const result: Partial<Record<TossSectorDuration, number | null>> = {};
  const changeRates = body["changeRates"];
  if (isRecord(changeRates)) {
    for (const duration of TOSS_SECTOR_DURATIONS) {
      if (duration in changeRates) result[duration] = asFiniteNumber(changeRates[duration]);
    }
    return result;
  }
  if (Array.isArray(changeRates)) {
    for (const row of changeRates) {
      if (!isRecord(row)) continue;
      const duration = row["duration"];
      if (
        typeof duration === "string" &&
        (TOSS_SECTOR_DURATIONS as readonly string[]).includes(duration)
      ) {
        result[duration as TossSectorDuration] = asFiniteNumber(row["changeRate"]);
      }
    }
    return result;
  }
  // 평면 필드형(changeRate1d 등)도 방어적으로 받는다.
  for (const duration of TOSS_SECTOR_DURATIONS) {
    const key = `changeRate${duration}`;
    if (key in body) result[duration] = asFiniteNumber(body[key]);
  }
  if (!Object.keys(result).length) {
    throw new Error("sector detail response has no change rates");
  }
  return result;
}

function emptyDurationValues(): TossSectorDurationValues {
  return { "1d": null, "1w": null, "1mo": null, "3mo": null, "6mo": null, "1y": null };
}

export function tossSectorSnapshotFileName(asOfDate: string): string {
  if (!DATE_PATTERN.test(asOfDate)) throw new Error(`invalid asOfDate: ${asOfDate}`);
  return `toss-sector-snapshot-${asOfDate.replaceAll("-", "")}.json`;
}

/** 기본 비활성: 명시적으로 "true"일 때만 켠다. */
export function isTossSectorSnapshotEnabled(value: string | undefined): boolean {
  return value === "true";
}

export interface CollectTossSectorSnapshotInput {
  /** 기본 비활성. false면 fetchJson을 한 번도 호출하지 않는다. */
  enabled: boolean;
  fetchJson: TossSectorFetchJson;
  asOfDate: string;
  collectedAt: string;
  collectionRole: TossSectorCollectionRole;
  tradingCalendar?: TossSectorTradingCalendarEvidence;
}

/**
 * 마스터 1회 + 랭킹 12회 + 필요한 depth 0·1 상세 보완을 수집해 스냅샷을 만든다.
 * 인증·기준 URL은 fetchJson 제공자(정기 수집기)가 책임진다.
 * 어떤 실패도 예외로 던지지 않는다: 마스터 실패는 FAILED, 부분 실패는
 * complete=false와 warnings로 남기고 결측을 유지한다.
 */
export async function collectTossSectorSnapshot(
  input: CollectTossSectorSnapshotInput,
): Promise<TossSectorCollectionResult> {
  if (!input.enabled) return { status: "DISABLED" };
  if (!DATE_PATTERN.test(input.asOfDate)) {
    return { status: "FAILED", error: `invalid asOfDate: ${input.asOfDate}` };
  }
  const warnings: string[] = [];
  let masterResponse: unknown;
  let master: TossSectorMasterEntry[];
  try {
    masterResponse = await input.fetchJson("/api/v1/sectors");
    master = parseTossSectorMaster(masterResponse);
  } catch (error) {
    return {
      status: "FAILED",
      error: `sector master collection failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const sectors = new Map<string, TossSectorSnapshotSector>();
  for (const entry of master) {
    sectors.set(entry.sectorId, {
      ...entry,
      changeRates: emptyDurationValues(),
      tradingAmounts: emptyDurationValues(),
      marketCapitalizations: emptyDurationValues(),
      changeRateSource: null,
    });
  }

  const rawRankings: TossSectorSnapshot["raw"]["rankings"] = [];
  // 랭킹 changeRate 0은 결측 신호일 수 있어 확정하지 않고 보류한다.
  const pendingZeroChangeRates = new Set<string>();
  const rankedSectorIds = new Set<string>();
  let complete = true;

  for (const type of TOSS_SECTOR_RANKING_TYPES) {
    for (const duration of TOSS_SECTOR_DURATIONS) {
      const path = `/api/v1/sectors/rankings?marketCountry=KR&type=${type}&duration=${duration}`;
      let response: unknown;
      let entries: TossSectorRankingEntry[];
      try {
        response = await input.fetchJson(path);
        entries = parseTossSectorRankings(response);
      } catch (error) {
        complete = false;
        warnings.push(
          `rankings ${type}/${duration} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      rawRankings.push({ type, duration, response });
      for (const entry of entries) {
        const sector = sectors.get(entry.sectorId);
        if (!sector) continue;
        rankedSectorIds.add(entry.sectorId);
        if (entry.changeRate !== null && entry.changeRate !== 0) {
          sector.changeRates[duration] = entry.changeRate;
          sector.changeRateSource = "ranking";
        } else if (entry.changeRate === 0 && sector.changeRates[duration] === null) {
          pendingZeroChangeRates.add(`${entry.sectorId}:${duration}`);
        }
        // 거래대금·시총은 MARKET_TRADING_AMOUNT 응답을 우선하고, 없으면 다른 타입 값으로 채운다.
        if (
          entry.tradingAmount !== null &&
          (sector.tradingAmounts[duration] === null || type === "MARKET_TRADING_AMOUNT")
        ) {
          sector.tradingAmounts[duration] = entry.tradingAmount;
        }
        if (
          entry.marketCapitalization !== null &&
          (sector.marketCapitalizations[duration] === null || type === "MARKET_TRADING_AMOUNT")
        ) {
          sector.marketCapitalizations[duration] = entry.marketCapitalization;
        }
      }
    }
  }

  // depth 0·1 중 랭킹에 없거나 changeRate 0(결측 의심)인 섹터는 상세로 보완한다.
  // 상세는 등락률만 있으므로 거래대금·시총은 결측(null)으로 남는다.
  const detailTargets = master.filter(
    (entry) =>
      entry.depth <= 1 &&
      (!rankedSectorIds.has(entry.sectorId) ||
        TOSS_SECTOR_DURATIONS.some((duration) =>
          pendingZeroChangeRates.has(`${entry.sectorId}:${duration}`),
        )),
  );
  const rawDetails: TossSectorSnapshot["raw"]["details"] = [];
  for (const target of detailTargets) {
    const sector = sectors.get(target.sectorId);
    if (!sector) continue;
    try {
      const response = await input.fetchJson(
        `/api/v1/sectors/${encodeURIComponent(target.sectorId)}`,
      );
      const changeRates = parseTossSectorDetailChangeRates(response);
      rawDetails.push({ sectorId: target.sectorId, response });
      let applied = false;
      for (const duration of TOSS_SECTOR_DURATIONS) {
        const value = changeRates[duration];
        // 상세의 0은 실제 0%로 확정한다(랭킹 0과 구분하는 것이 보완의 목적).
        if (value !== null && value !== undefined && sector.changeRates[duration] === null) {
          sector.changeRates[duration] = value;
          applied = true;
        }
      }
      if (applied && sector.changeRateSource === null) sector.changeRateSource = "detail";
    } catch (error) {
      complete = false;
      warnings.push(
        `sector detail ${target.sectorId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    status: "COLLECTED",
    snapshot: {
      schemaVersion: 1,
      kind: "toss-sector-snapshot",
      asOfDate: input.asOfDate,
      collectedAt: input.collectedAt,
      collectionRole: input.collectionRole,
      marketCountry: "KR",
      complete,
      sectors: [...sectors.values()],
      tradingCalendar: input.tradingCalendar ?? {
        weeklyWindowTradingDays: null,
        weeklyWindowTradingDates: null,
        calendarSource: null,
      },
      warnings,
      raw: { master: masterResponse, rankings: rawRankings, details: rawDetails },
    },
  };
}

/** 스냅샷 구조 검증. 문제가 있으면 사유 목록을 돌려주고, 없으면 빈 배열이다. */
export function validateTossSectorSnapshot(snapshot: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(snapshot)) return ["snapshot is not an object"];
  if (snapshot["schemaVersion"] !== 1) issues.push("schemaVersion must be 1");
  if (snapshot["kind"] !== "toss-sector-snapshot") issues.push("kind must be toss-sector-snapshot");
  if (typeof snapshot["asOfDate"] !== "string" || !DATE_PATTERN.test(snapshot["asOfDate"])) {
    issues.push("asOfDate must be YYYY-MM-DD");
  }
  if (snapshot["collectionRole"] !== "confirmed" && snapshot["collectionRole"] !== "correction") {
    issues.push("collectionRole must be confirmed or correction");
  }
  const sectors = snapshot["sectors"];
  if (!Array.isArray(sectors)) {
    issues.push("sectors must be an array");
  } else {
    const seen = new Set<string>();
    for (const sector of sectors) {
      if (!isRecord(sector) || typeof sector["sectorId"] !== "string") {
        issues.push("sector without sectorId");
        continue;
      }
      if (seen.has(sector["sectorId"])) issues.push(`duplicate sectorId: ${sector["sectorId"]}`);
      seen.add(sector["sectorId"]);
      for (const field of ["changeRates", "tradingAmounts", "marketCapitalizations"] as const) {
        const values = sector[field];
        if (!isRecord(values)) {
          issues.push(`${sector["sectorId"]}.${field} must be an object`);
          continue;
        }
        for (const duration of TOSS_SECTOR_DURATIONS) {
          const value = values[duration];
          if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
            issues.push(
              `${sector["sectorId"]}.${field}.${duration} must be a finite number or null`,
            );
          }
        }
      }
    }
  }
  const calendar = snapshot["tradingCalendar"];
  if (!isRecord(calendar)) {
    issues.push("tradingCalendar must be an object");
  } else {
    const days = calendar["weeklyWindowTradingDays"];
    if (days !== null && (typeof days !== "number" || !Number.isInteger(days) || days < 0)) {
      issues.push("tradingCalendar.weeklyWindowTradingDays must be a non-negative integer or null");
    }
    const dates = calendar["weeklyWindowTradingDates"];
    if (
      dates !== null &&
      (!Array.isArray(dates) ||
        dates.some((date) => typeof date !== "string" || !DATE_PATTERN.test(date)))
    ) {
      issues.push("tradingCalendar.weeklyWindowTradingDates must be YYYY-MM-DD dates or null");
    }
    if (typeof days === "number" && Array.isArray(dates) && dates.length !== days) {
      issues.push("tradingCalendar trading days count does not match trading dates");
    }
  }
  return issues;
}

export interface TossSectorAccumulationDecision {
  action: "ACCUMULATE" | "CORRECT_EXISTING" | "SKIP_DUPLICATE_CONFIRMED" | "SKIP_CORRECTION_ONLY";
  reason: string;
}

/**
 * 가상지수 누적 중복 방지 규칙 (MSG-135 보완 1, PR2가 그대로 사용).
 * - confirmed(20:10)는 기준일당 1회만 누적한다. 같은 asOfDate의 confirmed가 이미
 *   있으면 중복 적재하지 않는다.
 * - correction(08:15)은 같은 기준일의 확정 스냅샷을 보정할 수만 있고 누적 포인트를
 *   새로 만들지 않는다. 확정 스냅샷이 없는 기준일의 correction만으로는 누적하지
 *   않는다(그 날짜는 결측으로 두고 추정 보정하지 않는다).
 */
export function planTossSectorAccumulation(
  existing: readonly Pick<TossSectorSnapshot, "asOfDate" | "collectionRole">[],
  incoming: Pick<TossSectorSnapshot, "asOfDate" | "collectionRole">,
): TossSectorAccumulationDecision {
  const confirmedForDate = existing.some(
    (snapshot) =>
      snapshot.asOfDate === incoming.asOfDate && snapshot.collectionRole === "confirmed",
  );
  if (incoming.collectionRole === "confirmed") {
    return confirmedForDate
      ? {
          action: "SKIP_DUPLICATE_CONFIRMED",
          reason: `confirmed snapshot for ${incoming.asOfDate} already accumulated`,
        }
      : { action: "ACCUMULATE", reason: "first confirmed snapshot for the asOfDate" };
  }
  return confirmedForDate
    ? {
        action: "CORRECT_EXISTING",
        reason: "correction may amend the confirmed snapshot without a new index point",
      }
    : {
        action: "SKIP_CORRECTION_ONLY",
        reason: "correction without a confirmed snapshot does not create an index point",
      };
}

export type TossSectorMoneyFlowBaseline =
  | {
      status: "OK";
      /** 평소 수준으로 볼 1일 거래대금 기준값. */
      baselineDailyTradingAmount: number;
      basis: "accumulatedDailyAverage" | "calendarTradingDays";
      tradingDays: number;
    }
  | { status: "UNAVAILABLE"; reason: string };

/**
 * 거래대금 증감비율의 분모(평소 1일 거래대금) 결정 (MSG-135 보완 2, PR2가 그대로 사용).
 * - 자체 누적 일별 스냅샷이 5개 이상이면 최근 5일 평균을 주 지표로 쓴다.
 * - 그 전에는 1w 누적 거래대금을 실제 거래일 수(캘린더 근거)로 나눈다.
 *   휴장일이 있는 주는 거래일 수가 4 이하라 ÷5 고정은 분모를 왜곡하므로 쓰지 않는다.
 * - 거래일 수를 모르면 추정하지 않고 UNAVAILABLE로 둔다.
 */
export function resolveTossSectorMoneyFlowBaseline(input: {
  weeklyCumulativeTradingAmount: number | null;
  weeklyWindowTradingDays: number | null;
  /** 오래된 순으로 정렬된 자체 누적 1일 거래대금. 결측(null)은 제외하고 넘긴다. */
  accumulatedDailyTradingAmounts: readonly number[];
}): TossSectorMoneyFlowBaseline {
  const daily = input.accumulatedDailyTradingAmounts.filter(
    (value) => Number.isFinite(value) && value >= 0,
  );
  if (daily.length >= 5) {
    const recent = daily.slice(-5);
    return {
      status: "OK",
      baselineDailyTradingAmount: recent.reduce((sum, value) => sum + value, 0) / 5,
      basis: "accumulatedDailyAverage",
      tradingDays: 5,
    };
  }
  const tradingDays = input.weeklyWindowTradingDays;
  if (
    input.weeklyCumulativeTradingAmount !== null &&
    Number.isFinite(input.weeklyCumulativeTradingAmount) &&
    tradingDays !== null &&
    Number.isInteger(tradingDays) &&
    tradingDays > 0
  ) {
    return {
      status: "OK",
      baselineDailyTradingAmount: input.weeklyCumulativeTradingAmount / tradingDays,
      basis: "calendarTradingDays",
      tradingDays,
    };
  }
  return {
    status: "UNAVAILABLE",
    reason: "weekly trading days unknown and fewer than 5 accumulated daily snapshots",
  };
}
