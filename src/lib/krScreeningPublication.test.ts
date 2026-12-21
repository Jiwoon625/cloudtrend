import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { preliminarySource } from "../../tests/kr-preliminary-fixture";
import { pendingVkospiFixture, vkospiRow } from "../../tests/pending-vkospi-fixture";
import {
  applyKrScreeningPublication,
  parseKrPublicationRequest,
  classifyKrScreeningPublication,
  krSourcePublication,
} from "./krScreeningPublication";
import {
  buildKrSourcePublication,
  buildKrPendingSupersessions,
  readKrPendingBoundaryRows,
  verifyKrScreeningPublication,
} from "./krScreeningPublication.server";
import type { CanonicalSourceRow } from "./sourceData";
import type { AnalysisResult } from "./engine/pipeline";
import { sourceFingerprintRecords } from "./sourceFingerprintRecords";
const client = {} as SupabaseClient;
const hash = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

describe("source-bound KR preliminary publication", () => {
  it("verifies saved manifest and actual source date; late clock cannot turn pending FINAL", async () => {
    const { source, text } = preliminarySource();
    const p = await verifyKrScreeningPublication(client, "owner", [source], [text]);
    expect(p).toMatchObject({
      phase: "PRELIMINARY",
      financialSideEffects: false,
      asOfDate: source.max_date,
    });
    expect(p.heldFields.length).toBeGreaterThan(0);
    expect(await verifyKrScreeningPublication(client, "owner", [source], [text])).toEqual(p);
  });
  it("fails closed on manifest byte/hash mismatch and source hash mismatch", async () => {
    const { source, text } = preliminarySource();
    source.validation_result.krPublication.manifestText += " ";
    await expect(verifyKrScreeningPublication(client, "owner", [source], [text])).rejects.toThrow(
      "SHA-256",
    );
    const fresh = preliminarySource().source;
    fresh.file_hash = hash("wrong");
    expect(() => classifyKrScreeningPublication([fresh])).toThrow("binding");
  });
  it("cannot relabel pending source FINAL or remove its manifest declaration", async () => {
    const { source, text } = preliminarySource();
    source.validation_result.krPublication.phase = "FINAL";
    expect(() => classifyKrScreeningPublication([source])).toThrow();
    await expect(verifyKrScreeningPublication(client, "owner", [], [text])).rejects.toThrow(
      "PRELIMINARY",
    );
  });
  it("requires actual latest source date to match evidence", async () => {
    const { source, text } = preliminarySource();
    await expect(
      verifyKrScreeningPublication(
        client,
        "owner",
        [source],
        [text.replaceAll("2026-10-06", "2026-10-07")],
      ),
    ).rejects.toThrow("latest-date");
  });
  it("rejects another collector request and incomplete manifest even with a matching digest", () => {
    const { source } = preliminarySource();
    const request = { ...source.validation_result.krPublication, requestId: "another-request" };
    expect(() => buildKrSourcePublication(request, source)).toThrow("collector run");
    request.requestId = "synthetic-request";
    const manifest = JSON.parse(request.manifestText);
    manifest.complete = false;
    request.manifestText = JSON.stringify(manifest);
    request.manifestSha256 = hash(request.manifestText);
    expect(() => buildKrSourcePublication(request, source)).toThrow("collector run");
  });
  it.each([
    '[{"symbol":"TEST","name":"Synthetic","market":"KOSPI","type":"STOCK","date":"2026-10-06","close":100,"volume":1000,"marketCapSource":"KRX_PENDING_PUBLICATION"}]',
    "종목코드,name,market,type,일자,close,volume,marketCapSource\nTEST,Synthetic,KOSPI,STOCK,20261006,100,1000,KRX_PENDING_PUBLICATION\n",
    "symbol,name,market,type,date,close,volume,marketCapSource\nTEST,Synthetic,KOSPI,STOCK,2026/10/06,100,1000,KRX_PENDING_PUBLICATION\n",
  ])("normalizes a supported raw source format before date verification", async (text) => {
    const { source } = preliminarySource();
    source.file_hash = hash(text);
    source.validation_result.krPublication = buildKrSourcePublication(
      source.validation_result.krPublication,
      source,
    );
    expect((await verifyKrScreeningPublication(client, "owner", [source], [text])).phase).toBe(
      "PRELIMINARY",
    );
  });
  it("allowlists ingestion fields and never forwards supplied repair proofs or URLs", () => {
    const p = preliminarySource().source.validation_result.krPublication;
    const parsed = parseKrPublicationRequest({
      ...p,
      supersedesPending: [{ sourceId: "forged" }],
      callbackUrl: "https://invalid.example",
    });
    expect(Object.keys(parsed).sort()).toEqual([
      "manifestSha256",
      "manifestText",
      "phase",
      "requestId",
      "version",
    ]);
    expect(() => parseKrPublicationRequest({ ...p, phase: "UNKNOWN" })).toThrow("Invalid");
  });
  it("keeps legacy FINAL output and identity unchanged", () => {
    const analysis = { asOfDate: "2026-10-06", notes: [] } as unknown as AnalysisResult;
    const phase = classifyKrScreeningPublication([]);
    expect(applyKrScreeningPublication(analysis, phase)).toBe(analysis);
    const source = { id: "old", data_hash: "data", schema_hash: "schema", activated_at: null };
    expect(sourceFingerprintRecords([source])).toEqual([
      { id: "old", dataHash: "data", schemaHash: "schema", activatedAt: null, createdAt: null },
    ]);
  });
  it("persists phase in full analysis, changes identity and never certifies journals", () => {
    const { source } = preliminarySource();
    const analysis = { asOfDate: source.max_date, notes: [] } as unknown as AnalysisResult;
    const result = applyKrScreeningPublication(analysis, classifyKrScreeningPublication([source]));
    expect(result.krPublication?.financialSideEffects).toBe(false);
    expect(result.notes.join()).toContain("PRELIMINARY");
    expect(sourceFingerprintRecords([source])[0]).toHaveProperty("krPublication");
  });
  it("keeps all financial effects held when older rows are repaired but the latest date is PRELIMINARY", async () => {
    const old = preliminarySource("2026-10-06");
    const latest = preliminarySource("2026-10-13");
    latest.source.id = "later-pending-source";
    const text =
      "symbol,date,marketCapSource\nTEST,2026-10-06,KRX_STOCK\nTEST,2026-10-13,KRX_PENDING_PUBLICATION\n";
    latest.source.file_hash = hash(text);
    latest.source.validation_result.krPublication = buildKrSourcePublication(
      latest.source.validation_result.krPublication,
      latest.source,
    );
    expect(
      await verifyKrScreeningPublication(
        client,
        "owner",
        [old.source, latest.source],
        [old.text, text],
      ),
    ).toMatchObject({
      phase: "PRELIMINARY",
      asOfDate: "2026-10-13",
      financialSideEffects: false,
    });
    latest.source.validation_result.krPublication.supersedesPending = [
      {
        sourceId: old.source.id,
        fileHash: old.source.file_hash,
        dataHash: old.source.data_hash,
        schemaHash: old.source.schema_hash,
        asOfDate: old.source.max_date,
      },
    ];
    expect(() => classifyKrScreeningPublication([old.source, latest.source])).toThrow(
      "supersession",
    );
  });
  it("repairs a prior pending date in a later multi-day FINAL without relabeling its date", async () => {
    const { source, text } = preliminarySource();
    const finalDate = "2026-10-13";
    const request = { ...source.validation_result.krPublication, phase: "FINAL" as const };
    const manifest = JSON.parse(request.manifestText);
    manifest.latestKrxPublicationPending = false;
    manifest.latestKrxPendingDate = null;
    manifest.actualLatestPriceDate = finalDate;
    manifest.cutoffDateInclusive = finalDate;
    manifest.krxPublicationEvidence.phase = "FINAL";
    manifest.krxPublicationEvidence.calendar.latestSession = finalDate;
    manifest.krxPublicationEvidence.calendar.sessions.push(finalDate);
    for (const m of Object.values(manifest.krxPublicationEvidence.markets) as Record<
      string,
      unknown
    >[]) {
      m["status"] = "EXACT_READY";
      m["lastPublishedDate"] = finalDate;
      m["targetDate"] = finalDate;
      m["usableRows"] = 10;
    }
    request.manifestText = JSON.stringify(manifest);
    request.manifestSha256 = hash(request.manifestText);
    const final = {
      ...source,
      id: "later-source",
      max_date: finalDate,
      file_hash: hash("later-source"),
      data_hash: hash("later-data"),
      validation_result: { krPublication: source.validation_result.krPublication },
    };
    final.validation_result.krPublication = buildKrSourcePublication(request, final);
    const prior = {
      symbol: "TEST",
      date: source.max_date,
      type: "STOCK",
      marketCap: "",
      marketCapSource: "KRX_PENDING_PUBLICATION",
    } as unknown as CanonicalSourceRow;
    const repaired = { ...prior, marketCap: "1000000000", marketCapSource: "KRX_STOCK" };
    const latest = { ...repaired, date: finalDate };
    const proof = buildKrPendingSupersessions(
      [{ source, rows: [prior] }],
      [repaired, latest],
      finalDate,
    );
    expect(proof).toHaveLength(1);
    expect(proof[0]!.asOfDate).toBe(source.max_date);
    final.validation_result.krPublication.supersedesPending = proof;
    expect(classifyKrScreeningPublication([source, final])).toMatchObject({
      phase: "FINAL",
      asOfDate: finalDate,
      financialSideEffects: true,
    });
    expect(
      (
        await verifyKrScreeningPublication(
          client,
          "owner",
          [source, final],
          [
            text,
            `symbol,date,marketCapSource\nTEST,${source.max_date},KRX_STOCK\nTEST,${finalDate},KRX_STOCK\n`,
          ],
        )
      ).phase,
    ).toBe("FINAL");
    // A newer row does not repair the old date, nor does a positive estimate count as official.
    expect(buildKrPendingSupersessions([{ source, rows: [prior] }], [latest], finalDate)).toEqual(
      [],
    );
    expect(
      buildKrPendingSupersessions([{ source, rows: [prior] }], [prior, latest], finalDate),
    ).toEqual([]);
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [prior] }],
        [{ ...repaired, marketCapSource: "ESTIMATED" }, latest],
        finalDate,
      ),
    ).toEqual([]);
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [prior] }],
        [{ ...repaired, marketCap: "0" }, latest],
        finalDate,
      ),
    ).toEqual([]);
    // A later still-pending session keeps financial journals held even after the old repair.
    const next = preliminarySource("2026-10-14");
    expect(classifyKrScreeningPublication([source, final, next.source]).phase).toBe("PRELIMINARY");
    // Claimed future repair dates and malformed dates never admit a source.
    final.validation_result.krPublication.supersedesPending = [
      { ...proof[0]!, asOfDate: "2026-10-14" },
    ];
    expect(() => classifyKrScreeningPublication([source, final])).toThrow("supersession");
    final.validation_result.krPublication.supersedesPending = [
      { ...proof[0]!, asOfDate: "not-a-date" },
    ];
    expect(() => classifyKrScreeningPublication([source, final])).toThrow("supersession");
  });
  it("retires a pending generation on its boundary rows while its history stays merged", () => {
    const { source } = preliminarySource();
    const finalDate = "2026-10-13";
    const history = {
      symbol: "TEST",
      date: "2026-09-30",
      type: "STOCK",
      marketCap: "900000000",
      marketCapSource: "KRX_STOCK",
    } as unknown as CanonicalSourceRow;
    const pendingDate = {
      symbol: "TEST",
      date: source.max_date,
      type: "STOCK",
      marketCap: "",
      marketCapSource: "KRX_PENDING_PUBLICATION",
    } as unknown as CanonicalSourceRow;
    const official = { ...pendingDate, marketCap: "1000000000", marketCapSource: "KRX_STOCK" };
    const latest = { ...official, date: finalDate };
    // A compacted generation holds far more history than a later delta carries. That history is
    // not resent, yet it is not lost: the generation stays in the ordered merge, so only its own
    // date has to be reproduced with exact official capitalization.
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [history, pendingDate] }],
        [official, latest],
        finalDate,
      ),
    ).toHaveLength(1);
    expect(
      buildKrPendingSupersessions([{ source, rows: [history, pendingDate] }], [latest], finalDate),
    ).toEqual([]);
    // One symbol traded on the pending date and left behind keeps the generation pending.
    const other = { ...pendingDate, symbol: "OTHER" };
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [history, pendingDate, other] }],
        [official, latest],
        finalDate,
      ),
    ).toEqual([]);
    // A historical row still carrying a pending marker is not resolved history: boundary
    // coverage alone must not retire the source while that row stays unverified in the
    // merge. Repairing it with exact official capitalization admits the proof again.
    const pendingHistory = {
      ...history,
      marketCap: "",
      marketCapSource: "KRX_PENDING_PUBLICATION",
    } as unknown as CanonicalSourceRow;
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [pendingHistory, pendingDate] }],
        [official, latest],
        finalDate,
      ),
    ).toEqual([]);
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [pendingHistory, pendingDate] }],
        [history, official, latest],
        finalDate,
      ),
    ).toHaveLength(1);
    // Resending the historical row still pending, or with an estimate, is not a repair.
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [pendingHistory, pendingDate] }],
        [pendingHistory, official, latest],
        finalDate,
      ),
    ).toEqual([]);
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [pendingHistory, pendingDate] }],
        [{ ...history, marketCapSource: "ESTIMATED" }, official, latest],
        finalDate,
      ),
    ).toEqual([]);
    // An index-only generation carries no capitalization to repair; its boundary coverage is
    // the whole proof, and a missing index row still fails closed.
    const index = {
      symbol: "KOSPI",
      date: source.max_date,
      type: "INDEX",
      marketCap: "",
      marketCapSource: "",
    } as unknown as CanonicalSourceRow;
    const indexLatest = { ...index, date: finalDate };
    expect(
      buildKrPendingSupersessions([{ source, rows: [index] }], [index, indexLatest], finalDate),
    ).toHaveLength(1);
    expect(
      buildKrPendingSupersessions([{ source, rows: [index] }], [indexLatest], finalDate),
    ).toEqual([]);
  });
  it("reads a published part's boundary rows without expanding its history", () => {
    const text = [
      "symbol,name,market,type,date,marketCap,marketCapSource",
      "TEST,Synthetic,KOSPI,STOCK,2026-10-06,100,KRX_STOCK",
      "TEST,Synthetic,KOSPI,STOCK,2026-09-30,90,KRX_STOCK",
      "KOSPI,Index,INDEX,INDEX,2026-10-06,,,",
    ].join("\n");
    expect(readKrPendingBoundaryRows(text, "2026-10-06")).toEqual([
      {
        symbol: "TEST",
        date: "2026-10-06",
        type: "STOCK",
        marketCap: "100",
        marketCapSource: "KRX_STOCK",
      },
      { symbol: "KOSPI", date: "2026-10-06", type: "INDEX", marketCap: "", marketCapSource: "" },
    ]);
    // Raw collector parts name the type column securityType; both names bind the same proof.
    const raw = text.replace("market,type,date", "market,securityType,date");
    expect(readKrPendingBoundaryRows(raw, "2026-10-06")).toHaveLength(2);
    // Resolved history stays uncollected, but an older row still carrying a pending
    // marker is read alongside the boundary so the proof can refuse to retire it.
    const pendingHistory = text.replace(
      "TEST,Synthetic,KOSPI,STOCK,2026-09-30,90,KRX_STOCK",
      "TEST,Synthetic,KOSPI,STOCK,2026-09-30,,KRX_PENDING_PUBLICATION",
    );
    expect(readKrPendingBoundaryRows(pendingHistory, "2026-10-06")).toEqual([
      {
        symbol: "TEST",
        date: "2026-10-06",
        type: "STOCK",
        marketCap: "100",
        marketCapSource: "KRX_STOCK",
      },
      {
        symbol: "TEST",
        date: "2026-09-30",
        type: "STOCK",
        marketCap: "",
        marketCapSource: "KRX_PENDING_PUBLICATION",
      },
      { symbol: "KOSPI", date: "2026-10-06", type: "INDEX", marketCap: "", marketCapSource: "" },
    ]);
    // Without the columns the proof needs, the caller must fall back instead of trusting a guess.
    expect(
      readKrPendingBoundaryRows("symbol,date,close\nTEST,2026-10-06,100\n", "2026-10-06"),
    ).toBeNull();
    expect(
      readKrPendingBoundaryRows('[{"symbol":"TEST","date":"2026-10-06"}]', "2026-10-06"),
    ).toBeNull();
  });
  it("requires explicit exact evidence to supersede pending; preserves retry request identity", async () => {
    const { source } = preliminarySource();
    const request = { ...source.validation_result.krPublication, phase: "FINAL" as const };
    const manifest = JSON.parse(request.manifestText);
    manifest.latestKrxPublicationPending = false;
    manifest.krxPublicationEvidence.phase = "FINAL";
    for (const m of Object.values(manifest.krxPublicationEvidence.markets) as Record<
      string,
      unknown
    >[]) {
      m["status"] = "EXACT_READY";
      m["lastPublishedDate"] = source.max_date;
      m["usableRows"] = 10;
    }
    request.manifestText = JSON.stringify(manifest);
    request.manifestSha256 = hash(request.manifestText);
    const final = {
      ...source,
      id: "exact-source",
      file_hash: hash("exact-source"),
      data_hash: hash("exact-data"),
    };
    final.validation_result = { krPublication: buildKrSourcePublication(request, final) };
    expect(classifyKrScreeningPublication([source, final]).phase).toBe("PRELIMINARY");
    expect(classifyKrScreeningPublication([final]).phase).toBe("FINAL");
    expect(classifyKrScreeningPublication([final, source]).phase).toBe("PRELIMINARY");
    const oldRow = {
      symbol: "TEST",
      date: source.max_date,
      type: "STOCK",
      marketCap: "",
      marketCapSource: "KRX_PENDING_PUBLICATION",
    } as unknown as CanonicalSourceRow;
    const exactRow = { ...oldRow, marketCap: "1000000000", marketCapSource: "KRX_STOCK" };
    const proof = buildKrPendingSupersessions(
      [{ source, rows: [oldRow] }],
      [exactRow],
      source.max_date,
    );
    expect(proof).toHaveLength(1);
    final.validation_result.krPublication.supersedesPending = proof;
    expect(classifyKrScreeningPublication([source, final]).phase).toBe("FINAL");
    expect(
      (
        await verifyKrScreeningPublication(
          client,
          "owner",
          [source, final],
          [preliminarySource().text, "symbol,date,marketCapSource\nTEST,2026-10-06,KRX_STOCK\n"],
        )
      ).phase,
    ).toBe("FINAL");
    expect(
      buildKrPendingSupersessions([{ source, rows: [oldRow] }], [oldRow], source.max_date),
    ).toEqual([]);
    expect(
      buildKrPendingSupersessions(
        [{ source, rows: [oldRow, { ...oldRow, symbol: "MISSING" }] }],
        [exactRow],
        source.max_date,
      ),
    ).toEqual([]);
    expect(
      buildKrPendingSupersessions([{ source, rows: [oldRow] }], [exactRow], "2026-10-07"),
    ).toEqual([]);
    const forged = { ...request, supersedesPending: proof };
    expect(buildKrSourcePublication(forged, final).supersedesPending).toBeUndefined();
    final.validation_result.krPublication.supersedesPending![0]!.fileHash = hash("wrong");
    expect(classifyKrScreeningPublication([source, final]).phase).toBe("PRELIMINARY");
  });
});

describe("pending VKOSPI part publication", () => {
  it("accepts a previous-session VKOSPI part only from verified rows and collector evidence", async () => {
    const { request, source, rows } = pendingVkospiFixture();
    const publication = buildKrSourcePublication(request, source, rows);
    expect(publication).toMatchObject({
      phase: "PRELIMINARY",
      asOfDate: "2026-10-05",
      pendingPart: "VKOSPI",
      sourceFileHash: source.file_hash,
      manifestSha256: request.manifestSha256,
    });
    const record = { ...source, validation_result: { krPublication: publication } };
    expect(krSourcePublication(record)).toEqual(publication);
    const verified = await verifyKrScreeningPublication(
      client,
      "owner",
      [record],
      ["symbol,date\nVKOSPI,2026-10-05\n"],
    );
    expect(verified).toMatchObject({ phase: "PRELIMINARY", asOfDate: "2026-10-05" });
  });

  it("keeps the run phase when a FINAL run carries the pending VKOSPI part", () => {
    const { request, source, rows } = pendingVkospiFixture({ phase: "FINAL" });
    const publication = buildKrSourcePublication(request, source, rows);
    expect(publication).toMatchObject({
      phase: "FINAL",
      asOfDate: "2026-10-05",
      pendingPart: "VKOSPI",
    });
    expect(
      classifyKrScreeningPublication([
        { ...source, validation_result: { krPublication: publication } },
      ]).phase,
    ).toBe("FINAL");
  });

  it("validates a VKOSPI part that reaches the manifest session as a normal part", () => {
    const { request, rows } = pendingVkospiFixture({
      rows: [vkospiRow("2026-10-05"), vkospiRow("2026-10-06")],
    });
    const source = {
      max_date: "2026-10-06",
      file_hash: hash("file"),
      data_hash: hash("data"),
      schema_hash: hash("schema"),
    };
    const publication = buildKrSourcePublication(request, source, rows);
    expect(publication.pendingPart).toBeUndefined();
    expect(publication).toMatchObject({ phase: "PRELIMINARY", asOfDate: "2026-10-06" });
  });

  it.each<[string, Parameters<typeof pendingVkospiFixture>[0]]>([
    [
      "absent vkospi evidence",
      { edit: (m) => delete (m as Record<string, unknown>)["vkospiEvidence"] },
    ],
    [
      "unavailable vkospi evidence",
      { edit: (m) => void (m.vkospiEvidence.status = "UNAVAILABLE") },
    ],
    [
      "a different vkospi latest date",
      { edit: (m) => void (m.vkospiEvidence.latestDate = "2026-10-02") },
    ],
    ["a different vkospi row count", { edit: (m) => void (m.vkospiEvidence.rows = 3) }],
    [
      "a different previous session",
      { edit: (m) => void (m.krxPublicationEvidence.calendar.previousSession = "2026-10-02") },
    ],
    [
      "a session list without the previous session",
      { edit: (m) => void (m.krxPublicationEvidence.calendar.sessions = ["2026-10-06"]) },
    ],
    [
      "a market targeting the previous session",
      {
        edit: (m) => void (m.krxPublicationEvidence.markets["KOSPI"]!["targetDate"] = "2026-10-05"),
      },
    ],
    [
      "a non-VKOSPI row",
      { rows: [vkospiRow("2026-10-02"), vkospiRow("2026-10-05", { symbol: "KOSPI" })] },
    ],
    [
      "a stock-typed row",
      { rows: [vkospiRow("2026-10-02"), vkospiRow("2026-10-05", { type: "STOCK" })] },
    ],
  ])("rejects a VKOSPI part with %s", (_name, options) => {
    const { request, source, rows } = pendingVkospiFixture(options);
    expect(() => buildKrSourcePublication(request, source, rows)).toThrow("evidence mismatch");
  });

  it("never trusts a request-supplied pendingPart without verified part rows", () => {
    const { request, source, rows } = pendingVkospiFixture();
    expect(() => buildKrSourcePublication({ ...request, pendingPart: "VKOSPI" }, source)).toThrow(
      "latest-session evidence mismatch",
    );
    const mismatched = { ...request, pendingPart: "VKOSPI" as const };
    expect(buildKrSourcePublication(mismatched, source, rows).pendingPart).toBe("VKOSPI");
  });

  it("rejects stored pending parts with an unknown value or without supporting evidence", () => {
    const { request, source, rows } = pendingVkospiFixture();
    const publication = buildKrSourcePublication(request, source, rows);
    const record = { ...source, validation_result: { krPublication: publication } };
    const unknown = {
      ...record,
      validation_result: { krPublication: { ...publication, pendingPart: "KOSPI" } },
    };
    expect(() => krSourcePublication(unknown)).toThrow("Invalid KR publication pending part");
    expect(() => classifyKrScreeningPublication([unknown])).toThrow(
      "Invalid KR publication pending part",
    );
    const bad = pendingVkospiFixture({
      edit: (m) => void (m.vkospiEvidence.status = "UNAVAILABLE"),
    });
    const tampered = {
      ...record,
      validation_result: {
        krPublication: {
          ...publication,
          manifestText: bad.manifestText,
          manifestSha256: bad.request.manifestSha256,
        },
      },
    };
    expect(() => classifyKrScreeningPublication([tampered])).toThrow(
      "latest-session evidence mismatch",
    );
    const absent = pendingVkospiFixture({
      edit: (m) => delete (m as Record<string, unknown>)["vkospiEvidence"],
    });
    const tamperedAbsent = {
      ...record,
      validation_result: {
        krPublication: {
          ...publication,
          manifestText: absent.manifestText,
          manifestSha256: absent.request.manifestSha256,
        },
      },
    };
    expect(() => classifyKrScreeningPublication([tamperedAbsent])).toThrow(
      "latest-session evidence mismatch",
    );
  });

  it("retires the pending VKOSPI part on the next FINAL boundary coverage", () => {
    const pending = pendingVkospiFixture();
    const priorRecord = {
      ...pending.source,
      validation_result: {
        krPublication: buildKrSourcePublication(pending.request, pending.source, pending.rows),
      },
    };
    const finalDate = "2026-10-13";
    const finalFixture = pendingVkospiFixture({
      phase: "FINAL",
      latest: finalDate,
      previous: "2026-10-12",
      rows: [vkospiRow("2026-10-12"), vkospiRow(finalDate)],
    });
    const finalSource = {
      max_date: finalDate,
      file_hash: hash("final-file"),
      data_hash: hash("final-data"),
      schema_hash: hash("final-schema"),
    };
    // A full VKOSPI part reaching the FINAL session is an ordinary part; its rows also carry
    // the prior pending boundary (VKOSPI 2026-10-05) that retires the pending generation.
    const finalPublication = buildKrSourcePublication(
      finalFixture.request,
      finalSource,
      finalFixture.rows,
    );
    expect(finalPublication.pendingPart).toBeUndefined();
    const finalRecord = { ...finalSource, validation_result: { krPublication: finalPublication } };
    const priorBoundary = [
      { symbol: "VKOSPI", date: "2026-10-02", type: "INDEX", marketCap: "", marketCapSource: "" },
      { symbol: "VKOSPI", date: "2026-10-05", type: "INDEX", marketCap: "", marketCapSource: "" },
    ];
    const incoming = [
      ...priorBoundary,
      { symbol: "VKOSPI", date: finalDate, type: "INDEX", marketCap: "", marketCapSource: "" },
    ];
    const proof = buildKrPendingSupersessions(
      [{ source: priorRecord, rows: priorBoundary }],
      incoming,
      finalDate,
    );
    expect(proof).toEqual([
      {
        sourceId: priorRecord.id,
        fileHash: priorRecord.file_hash,
        dataHash: priorRecord.data_hash,
        schemaHash: priorRecord.schema_hash,
        asOfDate: "2026-10-05",
      },
    ]);
    expect(classifyKrScreeningPublication([priorRecord, finalRecord]).phase).toBe("PRELIMINARY");
    finalRecord.validation_result.krPublication.supersedesPending = proof;
    expect(classifyKrScreeningPublication([priorRecord, finalRecord])).toMatchObject({
      phase: "FINAL",
      asOfDate: finalDate,
    });
  });
});
