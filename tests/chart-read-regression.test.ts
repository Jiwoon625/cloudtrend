import { gzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, expect, test, vi } from "vitest";
import { warmFullInstrumentCharts } from "../src/lib/fullInstrumentCharts.server";
import { warmRecentCharts, type ChartContext } from "../src/lib/instrumentChartStore.server";
import { runFullMarketAnalysis } from "../src/lib/engine/fullMarketAnalysis";
import { DEFAULT_SCORING_CONFIG } from "../src/lib/engine/scoring";
import { createEtfChartFixture } from "./fixtures/etf-chart-fixture";
import { getMockDataset } from "../src/lib/engine/mockProvider";
import { stableCacheJson } from "../src/lib/screeningCacheContract";
import { chartPath } from "../src/lib/instrumentChartContract";
const identity = { inputFingerprint: "a".repeat(64), resultDigest: "b".repeat(64) };
afterEach(() => vi.restoreAllMocks());
function fixture(
  ctx: ChartContext,
  failure: "none" | "transient" | "permanent" | "corrupt" | "wrong",
) {
  const files = new Map<string, Uint8Array>();
  const row = ctx.analysis.rows[0]!;
  const target = `owner/${chartPath(identity, row.instrument.symbol, "all", row.instrument.instrumentType === "ETF" ? "etf" : "scored")}`;
  let reads = 0;
  const download = vi.fn(async (path: string) => {
    if (path === target && ++reads >= 2) {
      if (failure === "permanent" || (failure === "transient" && reads === 2))
        return { data: null, error: { statusCode: "403", message: "Forbidden" } };
      if (failure === "corrupt")
        return { data: new Blob([new Uint8Array(gzipSync("broken JSON"))]), error: null };
      if (failure === "wrong")
        return {
          data: new Blob([
            new Uint8Array(gzipSync(JSON.stringify({ [row.instrument.symbol]: { chart: [] } }))),
          ]),
          error: null,
        };
    }
    return files.has(path)
      ? { data: new Blob([files.get(path)! as BlobPart]), error: null }
      : { data: null, error: { statusCode: "404", message: "Object not found" } };
  });
  const client = {
    storage: {
      from: () => ({
        download,
        upload: async (path: string, bytes: Uint8Array) => {
          files.set(path, bytes);
          return { error: null };
        },
      }),
    },
  } as unknown as SupabaseClient;
  return { client, files };
}
for (const market of ["ETF", "STOCK"] as const) {
  test(`${market}: transient failure preserves every stored byte, coverage and screening/entry/exit fields`, async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dataset = market === "ETF" ? createEtfChartFixture(140) : getMockDataset();
    if (market === "STOCK")
      dataset.instruments = dataset.instruments.filter((row) => row.instrumentType === "STOCK");
    const ctx = {
      ...runFullMarketAnalysis(dataset, DEFAULT_SCORING_CONFIG),
      config: DEFAULT_SCORING_CONFIG,
    };
    const before = stableCacheJson(ctx.analysis);
    const baseline = fixture(ctx, "none"),
      flaky = fixture(ctx, "transient");
    for (const f of [baseline, flaky]) await warmRecentCharts(f.client, "owner", identity, ctx);
    const a = await warmFullInstrumentCharts(baseline.client, "owner", identity, ctx, {
      includeStocks: true,
    });
    const b = await warmFullInstrumentCharts(flaky.client, "owner", identity, ctx, {
      includeStocks: true,
    });
    expect(b).toEqual(a);
    expect([...flaky.files].sort(([a], [b]) => a.localeCompare(b))).toEqual(
      [...baseline.files].sort(([a], [b]) => a.localeCompare(b)),
    );
    expect(stableCacheJson(ctx.analysis)).toBe(before);
  });
}
test.each(["permanent", "corrupt", "wrong"] as const)(
  "%s readback cannot publish any new completion marker",
  async (failure) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = {
      ...runFullMarketAnalysis(createEtfChartFixture(140), DEFAULT_SCORING_CONFIG),
      config: DEFAULT_SCORING_CONFIG,
    };
    const f = fixture(ctx, failure);
    await warmRecentCharts(f.client, "owner", identity, ctx);
    await expect(
      warmFullInstrumentCharts(f.client, "owner", identity, ctx, {
        readOptions: { deadlineMs: Date.now() + 100 },
      }),
    ).rejects.toThrow("Full-history chart verification failed");
    expect([...f.files.keys()].some((key) => key.endsWith("-all-ready.json.gz"))).toBe(false);
  },
);
test("an expired full-verification budget returns no completion markers", async () => {
  const ctx = {
    ...runFullMarketAnalysis(createEtfChartFixture(140), DEFAULT_SCORING_CONFIG),
    config: DEFAULT_SCORING_CONFIG,
  };
  const f = fixture(ctx, "none");
  await expect(
    warmFullInstrumentCharts(f.client, "owner", identity, ctx, { readOptions: { deadlineMs: 0 } }),
  ).rejects.toThrow("deadline exceeded");
  expect(f.files.size).toBe(0);
});
