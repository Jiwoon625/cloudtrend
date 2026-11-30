import { createEtfChartFixture } from "./fixtures/etf-chart-fixture";
import { runFullMarketAnalysis } from "../src/lib/engine/fullMarketAnalysis";
import { DEFAULT_SCORING_CONFIG } from "../src/lib/engine/scoring";
import { gzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { expect, test, vi } from "vitest";
import {
  prepareVerifiedCharts,
  readChartPreparationStatus,
  writeChartPreparationStatus,
} from "../src/lib/chartPreparation.server";
import { chartPreparationPath } from "../src/lib/chartPreparation";
import { chartReadyPath } from "../src/lib/instrumentChartContract";

const identity = { inputFingerprint: "a".repeat(64), resultDigest: "b".repeat(64) };
function fixture() {
  let fail = false;
  const files = new Map<string, Uint8Array>();
  const client = {
    storage: {
      from: () => ({
        upload: async (key: string, bytes: Uint8Array) => {
          files.set(key, bytes);
          return { error: null };
        },
        download: async (key: string) =>
          fail && key.includes("-all-etf")
            ? { data: null, error: { statusCode: "403", message: "Forbidden" } }
            : files.has(key)
              ? { data: new Blob([files.get(key)! as BlobPart]), error: null }
              : { data: null, error: { statusCode: "404", message: "Object not found" } },
      }),
    },
  } as unknown as SupabaseClient;
  const markers = () => {
    for (const kind of ["scored", "etf"] as const) {
      files.set(
        `owner/${chartReadyPath(identity, kind)}`,
        gzipSync(JSON.stringify({ ready: { buckets: 1 } })),
      );
      files.set(
        `owner/${chartReadyPath(identity, kind).replace("-ready", "-all-ready")}`,
        gzipSync(
          JSON.stringify({ ready: { symbols: kind === "etf" ? 2 : 3, readbackVerified: true } }),
        ),
      );
    }
  };
  return {
    files,
    client,
    markers,
    fail: () => {
      fail = true;
    },
  };
}
test("old deployments need all readiness markers with exact verified universe counts", async () => {
  const f = fixture();
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("PREPARING");
  f.markers();
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("COMPLETED_VERIFIED");
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 4, etfs: 2 })).status,
  ).toBe("PREPARING");
});
test.each(["PREPARING", "INCOMPLETE"] as const)(
  "%s overrides stale completion markers",
  async (status) => {
    const f = fixture();
    f.markers();
    await writeChartPreparationStatus(f.client, "owner", {
      ...identity,
      version: "chart-preparation-v1",
      status,
      recent: false,
      full: false,
    });
    expect(
      (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 }))
        .status,
    ).toBe(status);
  },
);
test("cross-owner, cross-revision, corrupt and unreadable status cannot claim completion", async () => {
  const f = fixture();
  f.markers();
  expect(
    (await readChartPreparationStatus(f.client, "other", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("PREPARING");
  const key = `owner/${chartPreparationPath(identity)}`;
  f.files.set(key, new TextEncoder().encode("corrupt"));
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("UNKNOWN");
  f.files.set(
    key,
    gzipSync(
      JSON.stringify({
        status: {
          ...identity,
          version: "chart-preparation-v1",
          resultDigest: "c".repeat(64),
          status: "COMPLETED_VERIFIED",
        },
      }),
    ),
  );
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("UNKNOWN");
  expect(
    (
      await readChartPreparationStatus(
        f.client,
        "owner",
        identity,
        { stocks: 3, etfs: 2 },
        { deadlineMs: 0 },
      )
    ).status,
  ).toBe("UNKNOWN");
});

function context(withStock = false) {
  const dataset = createEtfChartFixture(140);
  if (withStock) {
    dataset.instruments.push({
      ...dataset.instruments[0]!,
      id: "005930",
      symbol: "005930",
      instrumentType: "STOCK",
      market: "KOSPI",
    });
    dataset.bars["005930"] = dataset.bars["360750"]!.map((bar) => ({
      ...bar,
      open: bar.open * 100,
      high: bar.high * 100,
      low: bar.low * 100,
      close: bar.close * 100,
    }));
  }
  return {
    ...runFullMarketAnalysis(dataset, DEFAULT_SCORING_CONFIG),
    config: DEFAULT_SCORING_CONFIG,
  };
}

test("full repair clears an earlier INCOMPLETE status only after verified readback", async () => {
  const f = fixture();
  await writeChartPreparationStatus(f.client, "owner", {
    ...identity,
    version: "chart-preparation-v1",
    status: "INCOMPLETE",
    recent: false,
    full: false,
  });
  const result = await prepareVerifiedCharts(
    f.client,
    "owner",
    { ...identity, version: "publication-v1", accessToken: "never-echo-this" } as typeof identity,
    context(),
  );
  expect(result.full).toBe(true);
  const status = await readChartPreparationStatus(f.client, "owner", identity, {
    stocks: 0,
    etfs: 1,
  });
  expect(status.status).toBe("COMPLETED_VERIFIED");
  expect(status.version).toBe("chart-preparation-v1");
  expect(JSON.stringify(status)).not.toContain("never-echo-this");
  f.fail();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(
      prepareVerifiedCharts(f.client, "owner", identity, context(), {
        readOptions: { deadlineMs: Date.now() + 200 },
      }),
    ).rejects.toThrow();
    expect(
      (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 0, etfs: 1 }))
        .status,
    ).toBe("INCOMPLETE");
  } finally {
    vi.restoreAllMocks();
  }
});

test("ETF-only repair cannot mark unverified stocks complete", async () => {
  const f = fixture();
  const result = await prepareVerifiedCharts(f.client, "owner", identity, context(true), {
    includeStocks: false,
  });
  expect(result.full).toBe(false);
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 1, etfs: 1 })).status,
  ).toBe("INCOMPLETE");
});
