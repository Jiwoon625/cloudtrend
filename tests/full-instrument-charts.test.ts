import { expect, test, vi } from "vitest";
import { warmFullInstrumentCharts } from "../src/lib/fullInstrumentCharts.server";
import {
  createChartBundleReuse,
  prepareChartBucket,
  warmRecentEtfCharts,
} from "../src/lib/instrumentChartStore.server";
import { createHash } from "node:crypto";
import { runFullMarketAnalysis } from "../src/lib/engine/fullMarketAnalysis";
import { DEFAULT_SCORING_CONFIG } from "../src/lib/engine/scoring";
import { createEtfChartFixture } from "./fixtures/etf-chart-fixture";
import { chartPath, chartReadyPath } from "../src/lib/instrumentChartContract";

const identity = { inputFingerprint: "a".repeat(64), resultDigest: "b".repeat(64) };
function fixture() {
  const ctx = {
    ...runFullMarketAnalysis(createEtfChartFixture(140), DEFAULT_SCORING_CONFIG),
    config: DEFAULT_SCORING_CONFIG,
  };
  const files = new Map<string, Uint8Array>();
  const upload = vi.fn(
    async (
      key: string,
      value: Uint8Array,
    ): Promise<{ error: { statusCode?: string; message?: string } | null }> => {
      files.set(key, value);
      return { error: null };
    },
  );
  const download = vi.fn(async (key: string) =>
    files.has(key)
      ? { data: new Blob([files.get(key)! as BlobPart]), error: null }
      : { data: null, error: { statusCode: "404", message: "Object not found" } },
  );
  const client = { storage: { from: () => ({ upload, download }) } } as unknown as Parameters<
    typeof warmFullInstrumentCharts
  >[0];
  return { ctx, client, files, upload, download };
}

test("full ETF charts retain missing warmup and verify stored recent/full overlap", async () => {
  const { ctx, client, files, upload } = fixture();
  await warmRecentEtfCharts(client, "owner", identity, ctx);
  const coverage = await warmFullInstrumentCharts(client, "owner", identity, ctx);
  expect(coverage).toHaveLength(1);
  expect(coverage[0]).toMatchObject({ symbol: "360750", kind: "ETF", points: 140 });
  expect(coverage[0]!.m0Observations).toBe(21);
  const fullPath = `owner/${chartPath(identity, "360750", "all", "etf")}`;
  expect(files.has(fullPath)).toBe(true);
  expect(
    files.has(`owner/${chartReadyPath(identity, "etf").replace("-ready", "-all-ready")}`),
  ).toBe(true);
  const before = upload.mock.calls.filter(([key]) => key === fullPath).length;
  expect(await warmFullInstrumentCharts(client, "owner", identity, ctx)).toEqual(coverage);
  expect(upload.mock.calls.filter(([key]) => key === fullPath)).toHaveLength(before);
});

test("a transient Storage upload failure is retried for the chart bundle", async () => {
  const { ctx, client, files, upload } = fixture();
  await warmRecentEtfCharts(client, "owner", identity, ctx);
  const fullPath = `owner/${chartPath(identity, "360750", "all", "etf")}`;
  const original = upload.getMockImplementation()!;
  let failedOnce = false;
  upload.mockImplementation(async (key: string, value: Uint8Array) => {
    if (key === fullPath && !failedOnce) {
      failedOnce = true;
      return { error: { statusCode: "503", message: "Service Unavailable" } };
    }
    return original(key, value);
  });
  const coverage = await warmFullInstrumentCharts(client, "owner", identity, ctx);
  expect(coverage).toHaveLength(1);
  expect(failedOnce).toBe(true);
  expect(files.has(fullPath)).toBe(true);
  expect(upload.mock.calls.filter(([key]) => key === fullPath)).toHaveLength(2);
});

test("failed full-history storage readback never receives a completion marker", async () => {
  const { ctx, client, files, download } = fixture();
  await warmRecentEtfCharts(client, "owner", identity, ctx);
  const original = download.getMockImplementation()!;
  const fullPath = `owner/${chartPath(identity, "360750", "all", "etf")}`;
  download.mockImplementation(async (key) =>
    key === fullPath && files.has(key)
      ? { data: null, error: { statusCode: "404", message: "Object not found" } }
      : original(key),
  );
  await expect(warmFullInstrumentCharts(client, "owner", identity, ctx)).rejects.toThrow(
    "readback is missing",
  );
  expect([...files.keys()].some((key) => key.endsWith("etf-all-ready.json.gz"))).toBe(false);
});

test("readback verifies stored bytes by metadata instead of downloading full history again", async () => {
  const { ctx, files, upload, download } = fixture();
  const info = vi.fn(async (key: string) => {
    const bytes = files.get(key);
    return bytes
      ? {
          data: {
            metadata: {
              eTag: `"${createHash("md5").update(bytes).digest("hex")}"`,
              size: bytes.byteLength,
            },
          },
          error: null,
        }
      : { data: null, error: { statusCode: "404", message: "Object not found" } };
  });
  const client = {
    storage: { from: () => ({ upload, download, info }) },
  } as unknown as Parameters<typeof warmFullInstrumentCharts>[0];
  await warmRecentEtfCharts(client, "owner", identity, ctx);
  const coverage = await warmFullInstrumentCharts(client, "owner", identity, ctx);
  expect(coverage).toHaveLength(1);
  const fullPath = `owner/${chartPath(identity, "360750", "all", "etf")}`;
  const fullPricesPath = `owner/${chartPath(identity, "360750", "all", "etf-prices")}`;
  // One initial miss download each; readback used metadata, not a re-download.
  expect(download.mock.calls.filter(([key]) => key === fullPath)).toHaveLength(1);
  expect(download.mock.calls.filter(([key]) => key === fullPricesPath)).toHaveLength(1);
  expect(info.mock.calls.filter(([key]) => key === fullPath)).toHaveLength(1);
});

test("metadata mismatch falls back to the download readback comparison", async () => {
  const { ctx, files, upload, download } = fixture();
  const info = vi.fn(async () => ({
    data: { metadata: { eTag: '"00000000000000000000000000000000"', size: 1 } },
    error: null,
  }));
  const client = {
    storage: { from: () => ({ upload, download, info }) },
  } as unknown as Parameters<typeof warmFullInstrumentCharts>[0];
  await warmRecentEtfCharts(client, "owner", identity, ctx);
  const coverage = await warmFullInstrumentCharts(client, "owner", identity, ctx);
  expect(coverage).toHaveLength(1);
  const fullPath = `owner/${chartPath(identity, "360750", "all", "etf")}`;
  expect(files.has(fullPath)).toBe(true);
  // Initial miss + fallback readback download.
  expect(download.mock.calls.filter(([key]) => key === fullPath)).toHaveLength(2);
});

test("recent bucket bundles are downloaded once per reuse scope, not per symbol", async () => {
  const { ctx, client, download } = fixture();
  const reuse = createChartBundleReuse();
  await prepareChartBucket(
    client,
    "owner",
    identity,
    ctx,
    "360750",
    "120",
    "etf",
    false,
    false,
    undefined,
    reuse,
  );
  await prepareChartBucket(
    client,
    "owner",
    identity,
    ctx,
    "360750",
    "120",
    "etf",
    false,
    false,
    undefined,
    reuse,
  );
  const bucketPath = `owner/${chartPath(identity, "360750", "120", "etf")}`;
  // Initial miss + one readback verification of the newly written bucket;
  // the second symbol call reuses it with no further download.
  expect(download.mock.calls.filter(([key]) => key === bucketPath)).toHaveLength(2);
});

test("a stored-but-wrong recent bucket fails verification instead of being reused", async () => {
  const { ctx, files, upload } = fixture();
  const bucketPath = `owner/${chartPath(identity, "360750", "120", "etf")}`;
  const download = vi.fn(async (key: string) => {
    if (key === bucketPath && files.has(key))
      return {
        data: new Blob([
          (await import("node:zlib")).gzipSync(
            JSON.stringify({ "360750": { chart: [], history: [] } }),
          ) as BlobPart,
        ]),
        error: null,
      };
    return files.has(key)
      ? { data: new Blob([files.get(key)! as BlobPart]), error: null }
      : { data: null, error: { statusCode: "404", message: "Object not found" } };
  });
  const client = {
    storage: { from: () => ({ upload, download }) },
  } as unknown as Parameters<typeof warmFullInstrumentCharts>[0];
  await expect(
    prepareChartBucket(
      client,
      "owner",
      identity,
      ctx,
      "360750",
      "120",
      "etf",
      false,
      false,
      undefined,
      createChartBundleReuse(),
    ),
  ).rejects.toThrow("readback이 다릅니다");
});
