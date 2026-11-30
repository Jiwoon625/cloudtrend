import { gzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { expect, test, vi } from "vitest";
vi.mock("../src/lib/manualMaster.server", () => ({
  loadManualMaster: async () => ({ revision: 1, reviewStatus: "confirmed" }),
}));
import { loadMasterPriceExits } from "../src/lib/manualMasterPriceExit.server";
import { newMasterRow, type MasterSnapshot } from "../src/lib/manualMaster";
import type { DashboardIndex } from "../src/lib/dashboardOperations";
import { storageReadBudget } from "../src/lib/storageReadRetry";

test.each(["KOSPI", "ETF"] as const)(
  "%s read failure stays pending; recovery preserves the same confirmed exit",
  async (market) => {
    const symbol = "005930",
      date = "2026-11-27",
      start = "2026-11-24";
    const dates = [start, "2026-11-25", "2026-11-26", date];
    const bars = dates.map((tradeDate, i) => ({
      tradeDate,
      close: [10000, 13000, 12000, 9100][i]!,
      volume: 100,
    }));
    const snapshot: MasterSnapshot = {
      revision: 1,
      asOf: start,
      savedAt: start,
      reviewStatus: "confirmed",
      rows: [
        {
          ...newMasterRow(),
          symbol,
          quantity: "10",
          averageKrw: "10000",
          start,
          listing: "KOSPI",
          assetType: market === "ETF" ? "ETF" : "주식",
        },
      ],
    };
    const index = {
      date,
      tradeDates: dates,
      pricePublicationFinal: true,
      priceIdentity: { inputFingerprint: "a".repeat(64), resultDigest: "b".repeat(64) },
      rows: [{ symbol, market, date, price: 9100 }],
    } as DashboardIndex;
    async function run(failed: boolean) {
      const files = new Map<string, Blob>();
      const client = {
        storage: {
          from: () => ({
            download: async (path: string) => {
              if (path.includes("/cache/charts/"))
                return failed
                  ? { data: null, error: { statusCode: "403", message: "Forbidden" } }
                  : {
                      data: new Blob([
                        new Uint8Array(
                          gzipSync(JSON.stringify({ [symbol]: { chart: bars, history: [] } })),
                        ),
                      ]),
                      error: null,
                    };
              return files.has(path)
                ? { data: files.get(path)!, error: null }
                : { data: null, error: { statusCode: "404", message: "Object not found" } };
            },
            upload: async (path: string, data: Blob) => {
              files.set(path, data);
              return { error: null };
            },
          }),
        },
      } as unknown as SupabaseClient;
      return loadMasterPriceExits(
        client,
        "owner",
        snapshot,
        index,
        new Date("2026-11-27T09:00:00Z"),
        storageReadBudget(200),
      );
    }
    const pending = await run(true);
    expect(pending[symbol]?.reason).toBeNull();
    expect(pending[symbol]?.auditStatus).toBe("PENDING");
    const recovered = await run(false);
    expect(recovered[symbol]?.reason).toBe(market === "ETF" ? "E4" : "K4");
    expect(recovered[symbol]?.auditStatus).toBe("LATCHED");
  },
);
