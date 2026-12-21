import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseKrPublicationRequest } from "../src/lib/krScreeningPublication";
import {
  krSourcePublication,
  validateKrPublicationManifest,
} from "../src/lib/krScreeningPublication";
import { trustedSupabaseClient } from "./analysis-run-store";
import {
  registerSourceBytes,
  listSourceRecords,
  loadAnalysisSourceInputs,
  recordFor,
  type SourceRecord,
  type LoadedSourceInput,
} from "./source-registry-store";
import {
  validateSourceBytes,
  validateSourceText,
  visitDelimitedRows,
  compareSourceRows,
  type CanonicalSourceRow,
} from "../src/lib/sourceData";
import { isIndexOnlyDatePart } from "./index-only-date-part";
import {
  buildKrSourcePublication,
  buildKrPendingSupersessions,
  isKrPendingMarkerRow,
  readKrPendingBoundaryRows,
  type KrPendingBoundaryRow,
} from "../src/lib/krScreeningPublication.server";
import { runScreening } from "./run-screening";
import { publishDriveResult, maybeDriveHead } from "./publish-drive-result";
import { stableCacheJson } from "../src/lib/screeningCacheContract";
import { carryPublishedParentContracts, driveSourceBinding } from "./drive-parent-contracts";
import type { DriveResultSource } from "../src/lib/driveResultPublication";
import { logStage } from "../src/lib/pipelineStageLog";

interface PreparedRun {
  version: string;
  runId: string;
  mode: "drive" | "supabase" | "publish";
  parents?: string[];
  expectedHeadHash?: string | null;
  archiveFileId: string;
  archiveSha256: string;
  manifestSha256: string;
  parts: Array<{ path: string; sha256: string }>;
}
interface CollectorManifest {
  createdAt: string;
  actualLatestPriceDate: string;
  krxPublicationEvidence: {
    phase: string;
    calendar?: { latestSession?: string; previousSession?: string; sessions?: string[] };
  };
  vkospiEvidence?: {
    status?: string;
    latestDate?: string | null;
    rows?: number;
  };
  requestedSymbols?: string[];
  csv: Array<{ file: string; sha256: string; bytes: number }>;
}

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

async function readPreparedGroup(directory: string) {
  const spec = JSON.parse(
    await readFile(path.join(directory, "input.json"), "utf8"),
  ) as PreparedRun;
  if (
    spec.version !== "drive-screening-input-v1" ||
    !["drive", "supabase", "publish"].includes(spec.mode) ||
    !Array.isArray(spec.parts) ||
    !spec.parts.length
  )
    throw new Error("Invalid prepared Drive run");
  const manifestText = await readFile(path.join(directory, "collector-manifest.json"), "utf8");
  if (sha(manifestText) !== spec.manifestSha256)
    throw new Error("Collector manifest changed after preparation");
  const manifest = JSON.parse(manifestText) as CollectorManifest;
  const publication = parseKrPublicationRequest({
    version: "kr-screening-publication-v1",
    requestId: spec.runId,
    phase: manifest.krxPublicationEvidence?.phase,
    manifestText,
    manifestSha256: `sha256:${spec.manifestSha256}`,
  });
  validateKrPublicationManifest(publication, manifest.actualLatestPriceDate);
  // Validate every part before making any registry changes.
  const parts = await Promise.all(
    spec.parts.map(async (part) => {
      if (
        typeof part.path !== "string" ||
        path.basename(part.path) !== part.path ||
        !part.path.endsWith(".csv")
      )
        throw new Error("Invalid prepared source path");
      const bytes = new Uint8Array(await readFile(path.join(directory, part.path)));
      const entry = manifest.csv.find((entry) => entry.file === part.path);
      if (
        !entry ||
        sha(bytes) !== part.sha256 ||
        entry.sha256.replace(/^sha256:/, "") !== part.sha256 ||
        bytes.byteLength !== entry.bytes
      )
        throw new Error("Drive CSV does not match collector manifest");
      return {
        ...part,
        bytes,
      };
    }),
  );
  if (
    parts.length !== manifest.csv.length ||
    new Set(parts.map((p) => p.path)).size !== parts.length
  )
    throw new Error("Prepared CSV part set differs from manifest");
  return { spec, manifest, publication, parts };
}

/**
 * Boundary rows of a retained pending part that is not canonical CSV (legacy JSON or text):
 * the rows dated at its own as-of date, plus any older row still carrying a pending
 * marker, matching readKrPendingBoundaryRows so unresolved history cannot hide behind
 * a boundary-only proof on this path either.
 */
async function previousBoundaryRows(
  prior: LoadedSourceInput,
  asOfDate: string,
): Promise<KrPendingBoundaryRow[]> {
  const normalized = prior.validation.rows.length
    ? prior.validation
    : await validateSourceText(prior.text, "prior.csv");
  if (!normalized.valid) throw new Error("Previous pending source normalization failed");
  return normalized.rows
    .filter((row) => row.date === asOfDate || (row.date < asOfDate && isKrPendingMarkerRow(row)))
    .map(({ symbol, date, type, marketCap, marketCapSource }) => ({
      symbol,
      date,
      type,
      marketCap,
      marketCapSource,
    }));
}

export interface DriveScreeningHistory {
  inputs: LoadedSourceInput[];
  provenance: Record<string, unknown>;
  /** Enable only the bounded result writer after every calculation check has passed. */
  beforePublish?: (runId: string, publicationId: string) => void;
}
export async function runDriveScreening(
  root: string,
  upload = true,
  history?: DriveScreeningHistory,
) {
  const directory = path.resolve(root);
  const { spec, manifest, publication, parts } = await readPreparedGroup(directory);
  const userId = process.env["SUPABASE_USER_ID"];
  if (!userId || !/^[a-f0-9-]{36}$/i.test(userId)) throw new Error("Missing SUPABASE_USER_ID");
  if (history && spec.mode === "supabase") throw new Error("Drive history cannot register sources");
  const client = trustedSupabaseClient();
  if (spec.mode === "supabase" && (await maybeDriveHead(client, userId)))
    throw new Error(
      "Drive 게시 이력이 있습니다. 원천 재등록 방식과 섞지 말고 v1.1 결과 게시를 사용해 주세요.",
    );
  // Never let an old checkpoint replace a more recent operational screen.
  const active = await listSourceRecords(client, userId, "screening");
  if (active.some((s) => s.max_date && s.max_date > manifest.actualLatestPriceDate))
    throw new Error(
      "선택한 저장자료보다 최신 스크리닝이 있습니다. 과거 자료로 현재 화면을 덮어쓸 수 없습니다.",
    );
  const sourceReceipts: Record<string, unknown>[] = [];
  const receipt: Record<string, unknown> = {
    runId: spec.runId,
    mode: spec.mode,
    phase: publication.phase,
    status: spec.mode !== "supabase" ? "LOADING_HISTORY" : "REGISTERING",
    archiveFileId: spec.archiveFileId,
    archiveSha256: spec.archiveSha256,
    manifestSha256: spec.manifestSha256,
    startedAt: new Date().toISOString(),
    sources: sourceReceipts,
    sourceStorage: spec.mode !== "supabase" ? "GOOGLE_DRIVE" : "SUPABASE_STORAGE",
    dashboardPublished: false,
  };
  const receiptPath = path.join(directory, "execution-receipt.json");
  await mkdir(directory, { recursive: true });
  const save = () => writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  await save();
  logStage("drive-run-prepared", {
    mode: spec.mode,
    phase: publication.phase,
    parts: parts.length,
  });
  try {
    if (spec.mode !== "supabase") {
      // Use the established historical sources, then overlay verified Drive daily rows.
      // Virtual descriptors exist only in this process: the collector registry is untouched.
      const inputs = history
        ? [...history.inputs]
        : await loadAnalysisSourceInputs(client, userId, "screening", { compact: true });
      const baseline = inputs.map((i) => ({
        id: i.id,
        fileHash: i.fileHash,
        dataHash: i.dataHash,
      }));
      const groups: Array<Awaited<ReturnType<typeof readPreparedGroup>>> = [];
      let pinnedHead: Awaited<ReturnType<typeof maybeDriveHead>> = null;
      if (spec.mode === "publish" || history) {
        if (
          spec.expectedHeadHash === undefined ||
          !Array.isArray(spec.parents) ||
          spec.parents.length > 64
        )
          throw new Error("Missing Drive input head checkpoint");
        const head = await maybeDriveHead(client, userId);
        if ((head ? sha(stableCacheJson(head)) : null) !== spec.expectedHeadHash)
          throw new Error("Drive input head changed after preparation");
        pinnedHead = head;
        if (new Set(spec.parents).size !== spec.parents.length)
          throw new Error("Duplicate parent directory");
        for (const parent of spec.parents) {
          if (!/^parent-\d{3}$/.test(parent)) throw new Error("Invalid parent directory");
          groups.push(await readPreparedGroup(path.join(directory, parent)));
        }
      }
      groups.push({ spec, manifest, publication, parts });
      const missingSessions = new Map<string, Set<string>>();
      let requiredSymbols: string[] = [];
      if (spec.mode === "publish" || history) {
        const previous = manifest.krxPublicationEvidence.calendar?.previousSession;
        const priorDates = [
          ...(history
            ? inputs.map((i) => i.sourceRecord?.max_date ?? "")
            : active.map((s) => s.max_date ?? "")),
          ...groups.slice(0, -1).map((g) => g.manifest.actualLatestPriceDate),
        ];
        const through = priorDates.sort().at(-1) ?? "";
        if (previous && through < previous) {
          const sessions = manifest.krxPublicationEvidence.calendar?.sessions;
          if (!history || !sessions?.includes(previous) || !manifest.requestedSymbols?.length)
            throw new Error(
              `이전 거래일 ${previous}의 이력이 없습니다. 해당 날짜의 Drive run부터 실행해 주세요.`,
            );
          // A v7 delta may itself contain every intervening trading session. Verify its
          // normalized rows below instead of trusting a manifest coverage assertion.
          requiredSymbols = [...manifest.requestedSymbols, "KOSPI", "KOSDAQ"];
          for (const date of sessions)
            if (date > through && date <= previous) missingSessions.set(date, new Set());
        }
      }
      const proofSources: DriveResultSource[] = [];
      const seen = new Set<string>();
      // Boundary rows of each pending generation are read once: every part of this run judges
      // the same retained sources, and a compacted part's boundary is far smaller than it.
      const pendingBoundaries = new Map<string, KrPendingBoundaryRow[]>();
      // One run's transport parts split the same days, so a pending source can straddle the
      // boundary between two parts. Read this run's rows once and judge pending supersession
      // against all of them instead of the single part being recorded.
      const runPartValidation = new Map<string, Awaited<ReturnType<typeof validateSourceBytes>>>();
      const runRows: CanonicalSourceRow[] = [];
      if (publication.phase === "FINAL")
        for (const part of parts) {
          const validation = await validateSourceBytes({
            bytes: part.bytes,
            filename: part.path,
            streamingCsv: false,
          });
          if (!validation.valid) throw new Error(`Saved CSV validation failed: ${part.path}`);
          runPartValidation.set(part.path, validation);
          runRows.push(...validation.rows);
        }
      for (const group of groups) {
        if (group.spec === spec && (spec.mode === "publish" || history)) {
          const carried = await carryPublishedParentContracts(
            pinnedHead?.drivePublication,
            proofSources,
            inputs,
          );
          proofSources.splice(0, proofSources.length, ...carried);
        }
        for (const part of group.parts) {
          const validation =
            (group.spec === spec ? runPartValidation.get(part.path) : undefined) ??
            (await validateSourceBytes({
              bytes: part.bytes,
              filename: part.path,
              streamingCsv: group.publication.phase !== "FINAL",
            }));
          if (!validation.valid) throw new Error(`Saved CSV validation failed: ${part.path}`);
          if (group.spec === spec && missingSessions.size) {
            let symbol = -1,
              date = -1,
              close = -1;
            visitDelimitedRows(validation.canonicalCsv, (row, index) => {
              if (index === 0) {
                symbol = row.indexOf("symbol");
                date = row.indexOf("date");
                close = row.indexOf("close");
              } else if (Number(row[close]) > 0 && row[symbol]) {
                missingSessions.get(row[date] ?? "")?.add(row[symbol]!);
              }
            });
          }
          const id = `drive-${group.spec.runId}-${part.sha256.slice(0, 16)}`;

          const record = recordFor({
            id,
            userId,
            sourceType: "screening",
            origin: "github_action",
            storagePath: `drive://${group.spec.archiveFileId}/kr-outputs/${part.path}`,
            validation,
            overlap: compareSourceRows([], []),
          });
          const krPublication = buildKrSourcePublication(
            group.publication,
            record,
            validation.rows,
          );
          if (krPublication.phase === "FINAL") {
            const targets = validation.rows.filter(
              (r) => r.date === krPublication.asOfDate && ["STOCK", "ETF"].includes(r.type),
            );
            // The v7 delta carries separate KOSPI/KOSDAQ index parts. They hold verified prices and
            // flow only, so capitalization is asserted on stock/ETF parts and skipped for index ones.
            const indexOnlyPart = isIndexOnlyDatePart(validation.rows, krPublication.asOfDate);
            if (
              !indexOnlyPart &&
              (!targets.length ||
                targets.some(
                  (r) =>
                    !(Number(r.marketCap) > 0) ||
                    r["marketCapSource"] !== (r.type === "ETF" ? "KRX_ETF" : "KRX_STOCK"),
                ))
            )
              throw new Error(
                "FINAL requires exact official capitalization on actual latest source rows",
              );
            // Only this run's own parts may be read from the run-wide row set, and only they may
            // take on a new proof: a retained parent republishes the contract it already carried,
            // otherwise the previous Drive input history no longer matches.
            const isCurrentRun = group.spec === spec;
            const supersessionRows = isCurrentRun && runRows.length ? runRows : validation.rows;
            const repairs: NonNullable<typeof krPublication.supersedesPending> = [];
            for (const prior of inputs) {
              if (!prior.sourceRecord) continue;
              const priorPublication = krSourcePublication(prior.sourceRecord);
              if (priorPublication?.phase !== "PRELIMINARY") continue;
              // A pending generation is retired by its own as-of date rows. Its older resolved
              // rows stay in the calculation through the ordered merge of the source itself, so
              // a delta limited to recent sessions can still prove FINAL without resending that
              // history; an older row still carrying a pending marker must be repaired instead.
              let boundary = pendingBoundaries.get(prior.id);
              if (!boundary) {
                boundary =
                  readKrPendingBoundaryRows(prior.text, priorPublication.asOfDate) ??
                  (await previousBoundaryRows(prior, priorPublication.asOfDate));
                pendingBoundaries.set(prior.id, boundary);
              }
              if (!boundary.length) continue;
              const proofs = buildKrPendingSupersessions(
                [{ source: prior.sourceRecord, rows: boundary }],
                supersessionRows,
                krPublication.asOfDate,
              );
              if (proofs.length) repairs.push(...proofs);
            }
            if (repairs.length) krPublication.supersedesPending = repairs;
          }
          const savedAt = new Date(group.manifest.createdAt).toISOString();
          const source = {
            ...record,
            storage_bucket: "google-drive",
            status: "active",
            created_at: savedAt,
            activated_at: savedAt,
            updated_at: savedAt,
            superseded_by: null,
            validation_result: { ...record.validation_result, krPublication },
          } as SourceRecord;
          const proofSource: DriveResultSource = {
            archiveFileId: group.spec.archiveFileId,
            archiveSha256: group.spec.archiveSha256,
            csvFile: part.path,
            record: {
              id: source.id,
              data_hash: source.data_hash,
              schema_hash: source.schema_hash,
              file_hash: source.file_hash,
              max_date: source.max_date!,
              file_size_bytes: source.file_size_bytes,
              storage_bucket: "google-drive",
              storage_path: source.storage_path,
              activated_at: savedAt,
              created_at: source.created_at,
              validation_result: { krPublication },
            },
          };
          if (seen.has(id) || inputs.some((input) => input.id === id)) {
            // Re-running the exact already-published current archive is idempotent. The
            // parent contract was authenticated above; never let a collision replace it.
            const existing = proofSources.filter((entry) => entry.record.id === id);
            if (
              group.spec !== spec ||
              existing.length !== 1 ||
              stableCacheJson(driveSourceBinding(existing[0]!)) !==
                stableCacheJson(driveSourceBinding(proofSource))
            )
              throw new Error("Duplicate or modified Drive source identity");
            continue;
          }
          seen.add(id);
          proofSources.push(proofSource);
          inputs.push({
            id,
            fileName: part.path,
            bytes: part.bytes.byteLength,
            savedAt,
            text: validation.canonicalCsv,
            fileHash: validation.fileHash,
            dataHash: validation.dataHash,
            schemaHash: validation.schemaHash,
            validation: { ...validation, rows: [] },
            sourceRecord: source,
          });
          sourceReceipts.push({
            id,
            fileHash: validation.fileHash,
            dataHash: validation.dataHash,
          });
        }
      }
      for (const [date, symbols] of missingSessions)
        if (requiredSymbols.some((symbol) => !symbols.has(symbol)))
          throw new Error(`이전 거래일 ${date}의 종목·지수 이력이 불완전합니다.`);
      receipt["status"] = "SCREENING";
      await save();
      if (spec.mode === "publish" && process.env["CT_PREPARE_CHARTS"] === "true") {
        const cache = path.join(directory, "chart-inputs");
        await mkdir(cache, { recursive: true });
        const files = [];
        for (let i = 0; i < inputs.length; i++) {
          const name = `${String(i).padStart(4, "0")}.csv`,
            text = inputs[i]!.text;
          await writeFile(path.join(cache, name), text);
          files.push({ file: name, sha256: sha(text) });
        }
        await writeFile(path.join(cache, "index.json"), JSON.stringify(files));
      }
      logStage("drive-sources-validated", { sources: inputs.length });
      const result = await runScreening(
        ["--supabase-user-id", userId, "--output", path.join(directory, "results"), "--force"],
        inputs,
        {
          kind: "GOOGLE_DRIVE_WITH_REGISTERED_HISTORY",
          collectorRunId: spec.runId,
          archiveFileId: spec.archiveFileId,
          archiveSha256: spec.archiveSha256,
          manifestSha256: spec.manifestSha256,
          historicalSources: baseline,
          ...history?.provenance,
        },
      );
      receipt["phase"] = result?.summary.krPublication?.phase ?? "FINAL";
      logStage("drive-screening-calculated", { phase: receipt["phase"] });
      if (spec.mode === "publish") {
        if (!result) throw new Error("Calculated Drive result is missing");
        const published = await publishDriveResult({
          client,
          owner: userId,
          outputDir: result.outputDir,
          inputs,
          sources: proofSources,
          expectedHeadHash: spec.expectedHeadHash!,
          ...(history?.beforePublish ? { beforeWrite: history.beforePublish } : {}),
        });
        receipt["publication"] = published;
        receipt["dashboardPublished"] = true;
        receipt["sourceUploads"] = 0;
        logStage("drive-dashboard-published");
      }
    } else {
      for (const part of parts) {
        const exact = active.find((source) => source.file_hash === `sha256:${part.sha256}`);
        if (exact) {
          const saved = krSourcePublication(exact);
          if (
            !saved ||
            saved.manifestSha256 !== publication.manifestSha256 ||
            saved.requestId !== publication.requestId
          )
            throw new Error("Identical registered bytes have a different publication contract");
          sourceReceipts.push({ id: exact.id, hash: exact.file_hash, reused: true });
        } else {
          const registered = await registerSourceBytes({
            client,
            userId,
            sourceType: "screening",
            mode: "merge",
            origin: "github_action",
            filename: part.path,
            bytes: part.bytes,
            syncLegacy: false,
            krPublication: publication,
          });
          active.push(registered.source);
          sourceReceipts.push({
            id: registered.source.id,
            hash: registered.source.file_hash,
            reused: registered.reused,
          });
        }
        await save();
      }
      receipt["status"] = "SCREENING";
      await save();
      await runScreening([
        "--supabase-user-id",
        userId,
        "--output",
        path.join(directory, "results"),
        ...(upload ? ["--upload"] : []),
      ]);
      receipt["dashboardPublished"] = upload;
    }
    receipt["status"] = "COMPLETED";
    receipt["completedAt"] = new Date().toISOString();
    await save();
  } catch (error) {
    receipt["status"] = "FAILED";
    // Raw server errors can contain credentials or URLs; keep the durable receipt bounded.
    receipt["error"] =
      "스크리닝 실행 실패. GitHub 작업 로그에서 실패 단계를 확인하고 같은 실행을 재개해 주세요.";
    await save();
    throw error;
  }
}
