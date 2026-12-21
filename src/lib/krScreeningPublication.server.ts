import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  visitDelimitedRows,
  validateSourceText,
  sourceRowKey,
  type CanonicalSourceRow,
} from "./sourceData";
import {
  classifyKrScreeningPublication,
  unresolvedKrPendingSources,
  krSourcePublication,
  validateKrPublicationManifest,
  type KrPublicationRequest,
  type KrPublicationSource,
  type KrSourcePublication,
} from "./krScreeningPublication";
import { isPendingVkospiPart } from "../../scripts/pending-vkospi-part";

const sha = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
/** A raw pending marker is a fail-closed backstop, never an authorization to publish FINAL. */
export function assertNoUndeclaredKrPending(texts: readonly string[], declaredPending: boolean) {
  for (const text of texts) {
    // JSON legacy sources cannot conceal the marker either. Any retained pending row keeps
    // the source financial-write-ineligible until an explicit exact-source replacement.
    if (/PENDING_PUBLICATION|KRX_PENDING|KRX_PUBLICATION_PENDING/i.test(text) && !declaredPending)
      throw new Error("KRX pending source requires a verified PRELIMINARY publication contract");
  }
}
export function buildKrSourcePublication(
  request: KrPublicationRequest,
  source: {
    max_date: string | null;
    file_hash: string;
    data_hash: string;
    schema_hash: string;
  },
  partRows?: readonly CanonicalSourceRow[],
): KrSourcePublication {
  if (!source.max_date || sha(request.manifestText) !== request.manifestSha256)
    throw new Error("KR publication manifest SHA-256 mismatch");
  // 저녁·아침 실행의 VKOSPI 파트는 전일 확정분까지밖에 닿지 않는다. 수집 증거와 검증된
  // 파트 행이 그 경계를 증명할 때만 서버가 pendingPart를 부여하며, 요청에 실린 값은 버린다.
  const base: KrPublicationRequest = {
    version: request.version,
    phase: request.phase,
    requestId: request.requestId,
    manifestText: request.manifestText,
    manifestSha256: request.manifestSha256,
  };
  const pendingPart =
    partRows &&
    isPendingVkospiPart({
      rows: partRows,
      manifest: JSON.parse(request.manifestText) as unknown,
      maxDate: source.max_date,
    })
      ? ("VKOSPI" as const)
      : undefined;
  const effective: KrPublicationRequest = pendingPart ? { ...base, pendingPart } : base;
  validateKrPublicationManifest(effective, source.max_date);
  const result: KrSourcePublication = {
    ...base,
    ...(pendingPart ? { pendingPart } : {}),
    asOfDate: source.max_date,
    sourceFileHash: source.file_hash,
    sourceDataHash: source.data_hash,
    sourceSchemaHash: source.schema_hash,
  };
  krSourcePublication({ ...source, validation_result: { krPublication: result } });
  return result;
}
export async function verifyKrScreeningPublication(
  _client: SupabaseClient,
  _userId: string,
  sources: readonly KrPublicationSource[],
  texts: readonly string[] = [],
) {
  for (const source of sources) {
    const p = krSourcePublication(source);
    if (p && sha(p.manifestText) !== p.manifestSha256)
      throw new Error("KR publication manifest SHA-256 mismatch");
  }
  const publication = classifyKrScreeningPublication(sources);
  const rawTexts = texts.filter((_, index) => {
    const source = sources[index];
    return (
      !source ||
      krSourcePublication(source)?.phase !== "PRELIMINARY" ||
      unresolvedKrPendingSources(sources).includes(source)
    );
  });
  assertNoUndeclaredKrPending(rawTexts, publication.phase === "PRELIMINARY");
  // Source loaders already verify actual stored bytes against the registry file hash.
  // Also compare the parsed latest CSV date, so altered registry range metadata cannot pass.
  if (publication.phase === "PRELIMINARY" && texts.length) {
    let latest = "";
    for (const text of texts) {
      // Preserve bounded streaming for canonical CSV, which is the large collector path.
      // Other formats use exactly the registrar's supported grammar, not a second parser.
      let sourceLatest = "";
      let canonicalDates = !["[", "{"].includes(text.trimStart()[0] ?? "");
      let dateIndex = -1;
      if (canonicalDates)
        visitDelimitedRows(text, (row, index) => {
          if (index === 0) {
            dateIndex = row.findIndex(
              (value) =>
                value
                  .replace(/^\uFEFF/, "")
                  .trim()
                  .toLowerCase() === "date",
            );
            if (dateIndex < 0) canonicalDates = false;
          } else if (dateIndex >= 0) {
            const date = row[dateIndex] ?? "";
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) canonicalDates = false;
            else if (date > sourceLatest) sourceLatest = date;
          }
        });
      if (!canonicalDates) {
        const normalized = await validateSourceText(
          text,
          ["[", "{"].includes(text.trimStart()[0] ?? "") ? "source.json" : "source.csv",
        );
        if (!normalized.valid) throw new Error("KR publication raw source normalization failed");
        sourceLatest = normalized.stats.maxDate ?? "";
      }
      if (sourceLatest > latest) latest = sourceLatest;
    }
    if (latest !== publication.asOfDate)
      throw new Error("KR publication actual source latest-date mismatch");
  }
  return publication;
}

/**
 * A pending generation is proven by its boundary: the rows dated at its own as-of date.
 * Those are the rows that were unverified when it was published (KRX capitalization was
 * not out yet); every older resolved row keeps flowing into the ordered input merge from
 * that source itself, and a later source only enriches the same symbol·date key instead
 * of dropping it. An older row still carrying a pending marker is not resolved history,
 * though: retiring the whole source on boundary coverage alone would exclude its text
 * from the pending-marker check while that row stays in the calculation unverified, so
 * such a row must be repaired by the incoming source or the proof is refused.
 */
const PENDING_MARKER = /PENDING_PUBLICATION|KRX_PENDING|KRX_PUBLICATION_PENDING/i;
export function isKrPendingMarkerRow(row: KrPendingBoundaryRow): boolean {
  return PENDING_MARKER.test(row.marketCapSource ?? "");
}
export interface KrPendingBoundaryRow {
  symbol: string;
  date: string;
  type: string;
  marketCap: string;
  marketCapSource?: string | undefined;
}
const BOUNDARY_COLUMNS = ["symbol", "date", "type", "marketCap", "marketCapSource"] as const;
/** Registered canonical CSV names the type column `type`; raw collector parts call it `securityType`. */
const BOUNDARY_ALIASES: Record<(typeof BOUNDARY_COLUMNS)[number], readonly string[]> = {
  symbol: ["symbol"],
  date: ["date"],
  type: ["type", "securityType"],
  marketCap: ["marketCap"],
  marketCapSource: ["marketCapSource"],
};
/**
 * Reads the boundary rows of an already-published generation, plus any older row still
 * carrying a pending marker. A compacted pending part can hold more than a hundred
 * thousand rows while its boundary is a single session, so a streaming scan keeps this
 * proof bounded; resolved history is not collected. Returns null when the text is not a
 * delimited source that carries the needed columns, so the caller can fail closed
 * another way.
 */
export function readKrPendingBoundaryRows(
  text: string,
  asOfDate: string,
): KrPendingBoundaryRow[] | null {
  let columns: Record<string, number> | null = null;
  const rows: KrPendingBoundaryRow[] = [];
  try {
    visitDelimitedRows(text, (cells, index) => {
      if (index === 0) {
        const header = cells.map((value) => value.replace(/^\uFEFF/, "").trim());
        const resolved: Record<string, number> = {};
        for (const name of BOUNDARY_COLUMNS) {
          const position = BOUNDARY_ALIASES[name]
            .map((alias) => header.indexOf(alias))
            .find((value) => value >= 0);
          if (position === undefined) return;
          resolved[name] = position;
        }
        columns = resolved;
        return;
      }
      if (!columns) return;
      const date = cells[columns["date"]!] ?? "";
      const row: KrPendingBoundaryRow = {
        symbol: cells[columns["symbol"]!] ?? "",
        date,
        type: cells[columns["type"]!] ?? "",
        marketCap: cells[columns["marketCap"]!] ?? "",
        marketCapSource: cells[columns["marketCapSource"]!] ?? "",
      };
      // Boundary rows always; older rows only while they still carry a pending marker,
      // so unresolved history cannot hide behind a boundary-only proof.
      if (date === asOfDate || (date < asOfDate && isKrPendingMarkerRow(row))) rows.push(row);
    });
  } catch {
    return null;
  }
  return columns ? rows : null;
}
/** Only registration can derive this proof, after normalizing and verifying both byte sets. */
export function buildKrPendingSupersessions(
  previous: readonly { source: KrPublicationSource; rows: readonly KrPendingBoundaryRow[] }[],
  incoming: readonly KrPendingBoundaryRow[],
  asOfDate: string,
) {
  // The caller binds this date to the validated incoming source. Keep this helper
  // independently fail-closed: later date alone is not evidence of a repair.
  if (
    incoming
      .map((row) => row.date)
      .sort()
      .at(-1) !== asOfDate
  )
    return [];
  const incomingRows = new Map(incoming.map((row) => [sourceRowKey(row), row]));
  return previous.flatMap(({ source, rows }) => {
    const prior = krSourcePublication(source);
    if (prior?.phase !== "PRELIMINARY" || prior.asOfDate > asOfDate || !source.id) return [];
    // The incoming must reproduce every boundary row of the pending generation: a symbol
    // that was traded on that date cannot be left behind at its unverified values. A symbol
    // with no boundary row (delisted earlier, listed later) neither needs nor blocks this.
    const boundary = rows.filter((row) => row.date === prior.asOfDate);
    const covered =
      boundary.length > 0 && boundary.every((row) => incomingRows.has(sourceRowKey(row)));
    const targets = boundary.filter((row) => ["STOCK", "ETF"].includes(row.type));
    const repaired = targets.every((row) => {
      const next = incomingRows.get(sourceRowKey(row));
      return (
        next &&
        Number(next.marketCap) > 0 &&
        next["marketCapSource"] === (row.type === "ETF" ? "KRX_ETF" : "KRX_STOCK")
      );
    });
    // Historical rows omitted from the delta stay in the merge from this source itself,
    // so any of them still carrying a pending marker would remain unverified while the
    // superseded source's text leaves the pending-marker check. Refuse the proof unless
    // the incoming source repairs each such row: present, marker cleared, and for
    // stock/ETF rows exact official capitalization, same as the boundary repair.
    const historicalPending = rows.filter(
      (row) => row.date < prior.asOfDate && isKrPendingMarkerRow(row),
    );
    const historicalRepaired = historicalPending.every((row) => {
      const next = incomingRows.get(sourceRowKey(row));
      if (!next || isKrPendingMarkerRow(next)) return false;
      if (!["STOCK", "ETF"].includes(row.type)) return true;
      return (
        Number(next.marketCap) > 0 &&
        next["marketCapSource"] === (row.type === "ETF" ? "KRX_ETF" : "KRX_STOCK")
      );
    });
    if (!covered || !repaired || !historicalRepaired) return [];
    return [
      {
        sourceId: source.id,
        fileHash: prior.sourceFileHash,
        dataHash: prior.sourceDataHash,
        schemaHash: prior.sourceSchemaHash,
        asOfDate: prior.asOfDate,
      },
    ];
  });
}
