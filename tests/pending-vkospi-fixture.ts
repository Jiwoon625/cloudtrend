import { createHash } from "node:crypto";
import type { CanonicalSourceRow } from "../src/lib/sourceData";
import type { KrPublicationRequest } from "../src/lib/krScreeningPublication";

const hash = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

export function vkospiRow(date: string, overrides: Partial<CanonicalSourceRow> = {}) {
  return {
    symbol: "VKOSPI",
    name: "코스피 200 변동성지수",
    market: "INDEX",
    type: "INDEX",
    date,
    open: "",
    high: "",
    low: "",
    close: "44.17",
    volume: "",
    tradingValue: "",
    marketCap: "",
    foreignNetBuyValue: "",
    institutionNetBuyValue: "",
    sector: "MARKET_IDX",
    priceSource: "DATA_GO_KR_DERIVATION_INDEX",
    ...overrides,
  } as CanonicalSourceRow;
}

export interface PendingVkospiManifest {
  runId: string;
  complete: boolean;
  mode: string;
  createdAt: string;
  missingSymbolCount: number;
  missingSymbols: unknown[];
  missingIndexSymbols: unknown[];
  requestedSymbols: string[];
  actualLatestPriceDate: string;
  cutoffDateInclusive: string;
  latestKrxPublicationPending: boolean;
  latestKrxPendingDate: string | null;
  vkospiEvidence: {
    version: string;
    status: string;
    source: string;
    indexName: string;
    latestDate: string | null;
    rows: number;
    failureReason: string | null;
  };
  krxPublicationEvidence: {
    version: string;
    phase: "PRELIMINARY" | "FINAL";
    calendar: {
      checkedAt: string;
      latestSession: string;
      previousSession: string;
      sessions: string[];
      source: string;
    };
    markets: Record<string, Record<string, unknown>>;
  };
  [key: string]: unknown;
}

/** Synthetic collector evidence for a pending VKOSPI part; no real run identifiers. */
export function pendingVkospiFixture(
  options: {
    phase?: "PRELIMINARY" | "FINAL";
    latest?: string;
    previous?: string;
    rows?: CanonicalSourceRow[];
    edit?: (manifest: PendingVkospiManifest) => void;
  } = {},
) {
  const phase = options.phase ?? "PRELIMINARY";
  const latest = options.latest ?? "2026-10-06";
  const previous = options.previous ?? "2026-10-05";
  const rows = options.rows ?? [vkospiRow("2026-10-02"), vkospiRow(previous)];
  const manifest: PendingVkospiManifest = {
    runId: "synthetic-request",
    complete: true,
    mode: "SCREENING",
    createdAt: `${latest}T15:30:00Z`,
    missingSymbolCount: 0,
    missingSymbols: [],
    missingIndexSymbols: [],
    requestedSymbols: ["TEST"],
    actualLatestPriceDate: latest,
    cutoffDateInclusive: latest,
    latestKrxPublicationPending: phase === "PRELIMINARY",
    latestKrxPendingDate: phase === "PRELIMINARY" ? latest : null,
    vkospiEvidence: {
      version: "vkospi-evidence-v1",
      status: "PENDING_PUBLICATION",
      source: "DATA_GO_KR_DERIVATION_INDEX",
      indexName: "코스피 200 변동성지수",
      latestDate: previous,
      rows: rows.length,
      failureReason: null,
    },
    krxPublicationEvidence: {
      version: "krx-publication-readiness-v1",
      phase,
      calendar: {
        checkedAt: `${latest}T15:30:00Z`,
        latestSession: latest,
        previousSession: previous,
        sessions: [previous, latest],
        source: "TOSS_BOTH_MARKET_INDEX_CANDLES",
      },
      markets: Object.fromEntries(
        ["KOSPI", "KOSDAQ", "ETF"].map((market) => [
          market,
          phase === "PRELIMINARY"
            ? {
                status: "PENDING_PUBLICATION",
                targetDate: latest,
                lastPublishedDate: previous,
                provider: "KRX_OPENAPI",
                responseStatus: "empty_unconfirmed",
                rawRows: 0,
                usableRows: 0,
                referenceOnlyPrices: false,
              }
            : {
                status: "PUBLISHED",
                targetDate: latest,
                lastPublishedDate: latest,
                provider: "KRX_OPENAPI",
                responseStatus: "ok",
                rawRows: 1,
                usableRows: 1,
                referenceOnlyPrices: false,
              },
        ]),
      ),
    },
  };
  options.edit?.(manifest);
  const manifestText = JSON.stringify(manifest);
  const request: KrPublicationRequest = {
    version: "kr-screening-publication-v1",
    phase,
    requestId: "synthetic-request",
    manifestText,
    manifestSha256: hash(manifestText),
  };
  const maxDate =
    rows
      .map((row) => row.date)
      .sort()
      .at(-1) ?? "";
  const source = {
    id: "synthetic-vkospi-pending",
    max_date: maxDate || null,
    file_hash: hash("vkospi-file"),
    data_hash: hash("vkospi-data"),
    schema_hash: hash("vkospi-schema"),
  };
  return { request, source, rows, manifest, manifestText, latest, previous };
}
