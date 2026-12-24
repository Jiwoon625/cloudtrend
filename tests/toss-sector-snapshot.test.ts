import { describe, expect, it, vi } from "vitest";
import {
  collectTossSectorSnapshot,
  isTossSectorSnapshotEnabled,
  parseTossSectorDetailChangeRates,
  parseTossSectorMaster,
  parseTossSectorRankings,
  planTossSectorAccumulation,
  resolveTossSectorMoneyFlowBaseline,
  tossSectorSnapshotFileName,
  validateTossSectorSnapshot,
  type TossSectorFetchJson,
} from "../scripts/toss-sector-snapshot";

// 실호출 전 fixture: 명세 필드명(sectorId·name·depth·parentSectorId·changeRate·
// tradingAmount·marketCapitalization) 기준으로 만든 합성 응답이다.
const masterFixture = {
  result: [
    { sectorId: "S1", name: "반도체", depth: 0, parentSectorId: null },
    { sectorId: "S2", name: "메모리", depth: 1, parentSectorId: "S1" },
    { sectorId: "S3", name: "조용한 섹터", depth: 1, parentSectorId: "S1" },
    { sectorId: "S4", name: "소분류", depth: 2, parentSectorId: "S2" },
  ],
};

function rankingFixture(type: string, duration: string) {
  // S1은 모든 랭킹에, S2는 changeRate 0(결측 의심)으로, S3·S4는 랭킹에 없다.
  return {
    result: [
      {
        sectorId: "S1",
        changeRate: duration === "1d" ? 1.5 : 3.25,
        tradingAmount: type === "MARKET_TRADING_AMOUNT" ? 1000 : 999,
        marketCapitalization: 50000,
      },
      { sectorId: "S2", changeRate: 0, tradingAmount: 200, marketCapitalization: 8000 },
    ],
  };
}

const detailFixture = {
  result: {
    sectorId: "S2",
    changeRates: { "1d": 0, "1w": -0.4, "1mo": 2.1, "3mo": null, "6mo": 5, "1y": 12 },
  },
};

function fixtureFetcher(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const fetchJson: TossSectorFetchJson = async (path) => {
    calls.push(path);
    if (path in overrides) {
      const value = overrides[path];
      if (value instanceof Error) throw value;
      return value;
    }
    if (path === "/api/v1/sectors") return masterFixture;
    if (path.startsWith("/api/v1/sectors/rankings")) {
      const url = new URL(path, "https://example.invalid");
      return rankingFixture(
        url.searchParams.get("type") ?? "",
        url.searchParams.get("duration") ?? "",
      );
    }
    if (path === "/api/v1/sectors/S2" || path === "/api/v1/sectors/S3") {
      return path.endsWith("S2")
        ? detailFixture
        : { result: { sectorId: "S3", changeRates: { "1d": -1.2 } } };
    }
    throw new Error(`unexpected path ${path}`);
  };
  return { calls, fetchJson };
}

const baseInput = {
  enabled: true,
  asOfDate: "2026-12-24",
  collectedAt: "2026-12-24T20:10:00+09:00",
  collectionRole: "confirmed" as const,
};

describe("toss sector parsers", () => {
  it("parses master, rankings and detail change rates from fixture envelopes", () => {
    expect(parseTossSectorMaster(masterFixture)).toHaveLength(4);
    expect(parseTossSectorRankings(rankingFixture("TOP_GAINERS", "1d"))[0]).toEqual({
      sectorId: "S1",
      changeRate: 1.5,
      tradingAmount: 999,
      marketCapitalization: 50000,
    });
    expect(parseTossSectorDetailChangeRates(detailFixture)).toEqual({
      "1d": 0,
      "1w": -0.4,
      "1mo": 2.1,
      "3mo": null,
      "6mo": 5,
      "1y": 12,
    });
    expect(
      parseTossSectorDetailChangeRates({
        changeRates: [{ duration: "1d", changeRate: 0.7 }],
      }),
    ).toEqual({ "1d": 0.7 });
  });

  it("keeps missing numeric fields null instead of zero", () => {
    const [entry] = parseTossSectorRankings({ result: [{ sectorId: "S9" }] });
    expect(entry).toEqual({
      sectorId: "S9",
      changeRate: null,
      tradingAmount: null,
      marketCapitalization: null,
    });
  });
});

describe("collectTossSectorSnapshot", () => {
  it("is disabled by default and never calls the fetcher", async () => {
    const fetchJson = vi.fn(async () => masterFixture);
    const result = await collectTossSectorSnapshot({ ...baseInput, enabled: false, fetchJson });
    expect(result).toEqual({ status: "DISABLED" });
    expect(fetchJson).not.toHaveBeenCalled();
    expect(isTossSectorSnapshotEnabled(undefined)).toBe(false);
    expect(isTossSectorSnapshotEnabled("true")).toBe(true);
  });

  it("collects master + 12 rankings and supplements depth 0/1 details only", async () => {
    const { calls, fetchJson } = fixtureFetcher();
    const result = await collectTossSectorSnapshot({
      ...baseInput,
      fetchJson,
      tradingCalendar: {
        weeklyWindowTradingDays: 4,
        weeklyWindowTradingDates: ["2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23"],
        calendarSource: "fixture-calendar",
      },
    });
    expect(result.status).toBe("COLLECTED");
    if (result.status !== "COLLECTED") return;
    const { snapshot } = result;
    expect(calls.filter((path) => path.startsWith("/api/v1/sectors/rankings"))).toHaveLength(12);
    // depth 2(S4)는 상세 보완 대상이 아니다.
    expect(calls).not.toContain("/api/v1/sectors/S4");
    expect(snapshot.complete).toBe(true);
    expect(snapshot.raw.rankings).toHaveLength(12);
    expect(snapshot.raw.details.map((detail) => detail.sectorId)).toEqual(["S2", "S3"]);
    expect(validateTossSectorSnapshot(snapshot)).toEqual([]);
    expect(tossSectorSnapshotFileName(snapshot.asOfDate)).toBe(
      "toss-sector-snapshot-20261224.json",
    );

    const byId = new Map(snapshot.sectors.map((sector) => [sector.sectorId, sector]));
    // 랭킹 값 확정 + 거래대금은 MARKET_TRADING_AMOUNT 우선.
    expect(byId.get("S1")?.changeRates["1d"]).toBe(1.5);
    expect(byId.get("S1")?.tradingAmounts["1w"]).toBe(1000);
    expect(byId.get("S1")?.changeRateSource).toBe("ranking");
    // 랭킹 changeRate 0은 상세로 구분한다: 상세 0은 실제 0%로 확정, 결측은 null 유지.
    expect(byId.get("S2")?.changeRates["1d"]).toBe(0);
    expect(byId.get("S2")?.changeRates["3mo"]).toBeNull();
    expect(byId.get("S2")?.changeRateSource).toBe("detail");
    // 랭킹에 없는 섹터는 등락률만 보완되고 거래대금·시총은 결측이다.
    expect(byId.get("S3")?.changeRates["1d"]).toBe(-1.2);
    expect(byId.get("S3")?.tradingAmounts["1d"]).toBeNull();
    expect(byId.get("S3")?.marketCapitalizations["1d"]).toBeNull();
    // 합계·점유율 파생값은 만들지 않는다.
    expect(JSON.stringify(snapshot)).not.toMatch(/total|share/i);
  });

  it("returns FAILED instead of throwing when the master collection fails", async () => {
    const { fetchJson } = fixtureFetcher({ "/api/v1/sectors": new Error("boom") });
    const result = await collectTossSectorSnapshot({ ...baseInput, fetchJson });
    expect(result.status).toBe("FAILED");
  });

  it("keeps collecting with warnings when a ranking call fails", async () => {
    const failing = "/api/v1/sectors/rankings?marketCountry=KR&type=TOP_GAINERS&duration=1y";
    const { fetchJson } = fixtureFetcher({ [failing]: new Error("rate limited") });
    const result = await collectTossSectorSnapshot({ ...baseInput, fetchJson });
    expect(result.status).toBe("COLLECTED");
    if (result.status !== "COLLECTED") return;
    expect(result.snapshot.complete).toBe(false);
    expect(result.snapshot.warnings.join(" ")).toContain("TOP_GAINERS/1y");
  });
});

describe("planTossSectorAccumulation (MSG-135 duplicate guard)", () => {
  const confirmed = { asOfDate: "2026-12-24", collectionRole: "confirmed" as const };
  const correction = { asOfDate: "2026-12-24", collectionRole: "correction" as const };

  it("accumulates a confirmed snapshot once per asOfDate", () => {
    expect(planTossSectorAccumulation([], confirmed).action).toBe("ACCUMULATE");
    expect(planTossSectorAccumulation([confirmed], confirmed).action).toBe(
      "SKIP_DUPLICATE_CONFIRMED",
    );
    expect(
      planTossSectorAccumulation([confirmed], { ...confirmed, asOfDate: "2026-12-28" }).action,
    ).toBe("ACCUMULATE");
  });

  it("lets correction amend the confirmed date without a new index point", () => {
    expect(planTossSectorAccumulation([confirmed], correction).action).toBe("CORRECT_EXISTING");
    expect(planTossSectorAccumulation([], correction).action).toBe("SKIP_CORRECTION_ONLY");
  });
});

describe("resolveTossSectorMoneyFlowBaseline (MSG-135 holiday denominator)", () => {
  it("uses the actual 4 trading days of a holiday week, not a fixed divide-by-5", () => {
    const baseline = resolveTossSectorMoneyFlowBaseline({
      weeklyCumulativeTradingAmount: 400,
      weeklyWindowTradingDays: 4,
      accumulatedDailyTradingAmounts: [],
    });
    expect(baseline).toEqual({
      status: "OK",
      baselineDailyTradingAmount: 100,
      basis: "calendarTradingDays",
      tradingDays: 4,
    });
  });

  it("prefers the accumulated 5-day daily average once 5 snapshots exist", () => {
    const baseline = resolveTossSectorMoneyFlowBaseline({
      weeklyCumulativeTradingAmount: 400,
      weeklyWindowTradingDays: 4,
      accumulatedDailyTradingAmounts: [10, 20, 30, 40, 50, 60],
    });
    expect(baseline).toEqual({
      status: "OK",
      baselineDailyTradingAmount: 40,
      basis: "accumulatedDailyAverage",
      tradingDays: 5,
    });
  });

  it("does not guess a denominator when trading days are unknown", () => {
    expect(
      resolveTossSectorMoneyFlowBaseline({
        weeklyCumulativeTradingAmount: 400,
        weeklyWindowTradingDays: null,
        accumulatedDailyTradingAmounts: [10, 20],
      }).status,
    ).toBe("UNAVAILABLE");
  });
});

describe("validateTossSectorSnapshot", () => {
  it("flags a trading-calendar count mismatch", () => {
    const issues = validateTossSectorSnapshot({
      schemaVersion: 1,
      kind: "toss-sector-snapshot",
      asOfDate: "2026-12-24",
      collectionRole: "confirmed",
      sectors: [],
      tradingCalendar: {
        weeklyWindowTradingDays: 5,
        weeklyWindowTradingDates: ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"],
        calendarSource: "fixture-calendar",
      },
    });
    expect(issues.join(" ")).toContain("does not match");
  });
});
