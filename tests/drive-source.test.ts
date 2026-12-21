import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { preliminarySource } from "./kr-preliminary-fixture";
import { pendingVkospiFixture } from "./pending-vkospi-fixture";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  load: vi.fn(),
  register: vi.fn(),
  run: vi.fn(),
  head: vi.fn(),
  publish: vi.fn(),
}));
vi.mock("../scripts/analysis-run-store", async (original) => ({
  ...(await original<typeof import("../scripts/analysis-run-store")>()),
  trustedSupabaseClient: () => ({}),
}));
vi.mock("../scripts/source-registry-store", async (original) => ({
  ...(await original<typeof import("../scripts/source-registry-store")>()),
  listSourceRecords: mocks.list,
  loadAnalysisSourceInputs: mocks.load,
  registerSourceBytes: mocks.register,
}));
vi.mock("../scripts/run-screening", () => ({ runScreening: mocks.run }));
vi.mock("../scripts/publish-drive-result", () => ({
  maybeDriveHead: mocks.head,
  publishDriveResult: mocks.publish,
}));
import { runDriveScreening } from "../scripts/run-drive-screening";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
let directory: string;
let spec: { mode: string; [key: string]: unknown };
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.head.mockResolvedValue(null);
  mocks.publish.mockResolvedValue({ roundTripVerified: true, sourceUploads: 0 });
  vi.stubEnv("SUPABASE_USER_ID", "00000000-0000-4000-8000-000000000001");
  directory = await mkdtemp(path.join(tmpdir(), "drive-screening-test-"));
  const csv =
    "symbol,name,market,type,date,close,volume,marketCapSource\nKOSPI,Index,INDEX,INDEX,2026-10-06,2500,0,\nTEST,Synthetic,KOSPI,STOCK,2026-10-06,100,1000,KRX_PENDING_PUBLICATION\n";
  const manifest = JSON.parse(
    preliminarySource().source.validation_result.krPublication.manifestText,
  );
  Object.assign(manifest, {
    createdAt: "2026-10-06T16:00:00Z",
    csv: [{ file: "input.csv", sha256: sha(csv), bytes: Buffer.byteLength(csv) }],
  });
  const text = JSON.stringify(manifest);
  spec = {
    version: "drive-screening-input-v1",
    runId: manifest.runId,
    mode: "drive",
    archiveFileId: "synthetic_archive",
    archiveSha256: sha("archive"),
    manifestSha256: sha(text),
    parts: [{ path: "input.csv", sha256: sha(csv) }],
  };
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  await writeFile(path.join(directory, "collector-manifest.json"), text);
  await writeFile(path.join(directory, "input.csv"), csv);
  mocks.list.mockResolvedValue([]);
  mocks.load.mockImplementation(async () => [
    {
      id: "baseline",
      fileHash: "historical-hash",
      dataHash: "historical-data",
      text: "historical",
    },
  ]);
  mocks.run.mockResolvedValue({
    run: { id: "synthetic-engine-run" },
    summary: { krPublication: { phase: "PRELIMINARY" } },
  });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

test("direct mode overlays existing history with Drive data and never registers or publishes inputs", async () => {
  await runDriveScreening(directory);
  expect(mocks.register).not.toHaveBeenCalled();
  const [args, inputs, provenance] = mocks.run.mock.calls[0]!;
  expect(args).not.toContain("--upload");
  expect(args).toContain("--force");
  expect(inputs[0].id).toBe("baseline");
  expect(inputs[1].sourceRecord.storage_bucket).toBe("google-drive");
  expect(inputs[1].sourceRecord.validation_result.krPublication.phase).toBe("PRELIMINARY");
  expect(provenance.historicalSources).toEqual([
    { id: "baseline", fileHash: "historical-hash", dataHash: "historical-data" },
  ]);
  const receipt = JSON.parse(
    await readFile(path.join(directory, "execution-receipt.json"), "utf8"),
  );
  expect(receipt).toMatchObject({
    status: "COMPLETED",
    dashboardPublished: false,
    phase: "PRELIMINARY",
  });
  await runDriveScreening(directory);
  expect(mocks.register).not.toHaveBeenCalled();
});

test("Supabase mode uses the existing merge publisher and then runs dashboard publication", async () => {
  spec.mode = "supabase";
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  mocks.register.mockResolvedValue({
    source: { id: "registered", file_hash: "hash" },
    reused: false,
  });
  await runDriveScreening(directory);
  expect(mocks.register).toHaveBeenCalledWith(
    expect.objectContaining({ mode: "merge", syncLegacy: false }),
  );
  expect(mocks.run.mock.calls[0]![0]).toContain("--upload");
  expect(mocks.load).not.toHaveBeenCalled();
});

test("changed files and incomplete part sets stop before loading credentials or registering sources", async () => {
  await writeFile(path.join(directory, "input.csv"), "changed");
  await expect(runDriveScreening(directory)).rejects.toThrow("does not match");
  expect(mocks.list).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
});

test("a failed calculation saves a retryable receipt without changing the source registry", async () => {
  mocks.run.mockRejectedValue(new Error("synthetic failure"));
  await expect(runDriveScreening(directory)).rejects.toThrow("synthetic failure");
  const receipt = JSON.parse(
    await readFile(path.join(directory, "execution-receipt.json"), "utf8"),
  );
  expect(receipt.status).toBe("FAILED");
  expect(mocks.register).not.toHaveBeenCalled();
});

test("newer published source data prevents an accidental historical replay", async () => {
  mocks.list.mockResolvedValue([{ max_date: "2026-10-07" }]);
  await expect(runDriveScreening(directory)).rejects.toThrow("최신");
  expect(mocks.run).not.toHaveBeenCalled();
});

test("v1.1 calculates once and publishes only the result without registering source bytes", async () => {
  spec.mode = "publish";
  spec.parents = [];
  spec.expectedHeadHash = null;
  mocks.list.mockResolvedValue([{ max_date: "2026-10-05" }]);
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  mocks.run.mockResolvedValue({
    outputDir: directory,
    run: { id: "synthetic-engine-run" },
    summary: { krPublication: { phase: "PRELIMINARY" } },
  });
  await runDriveScreening(directory);
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.run.mock.calls[0]![0]).not.toContain("--upload");
  expect(mocks.publish).toHaveBeenCalledWith(
    expect.objectContaining({ owner: process.env["SUPABASE_USER_ID"], expectedHeadHash: null }),
  );
  const receipt = JSON.parse(
    await readFile(path.join(directory, "execution-receipt.json"), "utf8"),
  );
  expect(receipt).toMatchObject({
    dashboardPublished: true,
    sourceUploads: 0,
    phase: "PRELIMINARY",
  });
});

test("publishing a run cannot silently skip a missing previous trading session", async () => {
  spec.mode = "publish";
  spec.parents = [];
  spec.expectedHeadHash = null;
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  mocks.list.mockResolvedValue([{ max_date: "2026-10-02" }]);
  await expect(runDriveScreening(directory)).rejects.toThrow("이전 거래일");
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
});

test("a competing Drive history head blocks result publication", async () => {
  spec.mode = "publish";
  spec.parents = [];
  spec.expectedHeadHash = null;
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  mocks.head.mockResolvedValue({ version: "changed" });
  await expect(runDriveScreening(directory)).rejects.toThrow("head changed");
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});

test("legacy raw-source publication cannot silently drop prior Drive deltas", async () => {
  spec.mode = "supabase";
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  mocks.head.mockResolvedValue({ version: "drive-input-head-v1" });
  await expect(runDriveScreening(directory)).rejects.toThrow("v1.1");
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});

test("FINAL Drive input derives exact pending repair evidence from verified rows", async () => {
  const { validateSourceText, compareSourceRows } = await import("../src/lib/sourceData");
  const { recordFor } = await import("../scripts/source-registry-store");
  const { buildKrSourcePublication } = await import("../src/lib/krScreeningPublication.server");
  const oldText = await readFile(path.join(directory, "input.csv"), "utf8");
  const validation = await validateSourceText(oldText, "prior.csv");
  const raw = preliminarySource().source.validation_result.krPublication;
  const prior = recordFor({
    id: "prior-pending",
    userId: process.env["SUPABASE_USER_ID"]!,
    sourceType: "screening",
    origin: "github_action",
    storagePath: "prior.csv",
    validation,
    overlap: compareSourceRows([], []),
  });
  prior.validation_result = {
    ...prior.validation_result,
    krPublication: buildKrSourcePublication(raw, prior),
  };
  mocks.load.mockResolvedValue([
    {
      id: prior.id,
      fileHash: prior.file_hash,
      dataHash: prior.data_hash,
      schemaHash: prior.schema_hash,
      text: validation.canonicalCsv,
      validation: { ...validation, rows: [] },
      sourceRecord: prior,
    },
  ]);
  const csv = oldText
    .replace("marketCapSource\n", "marketCapSource,marketCap\n")
    .replace("2500,0,\n", "2500,0,,\n")
    .replace("KRX_PENDING_PUBLICATION\n", "KRX_STOCK,100000000000\n");
  const manifest = JSON.parse(
    await readFile(path.join(directory, "collector-manifest.json"), "utf8"),
  );
  manifest.latestKrxPublicationPending = false;
  manifest.krxPublicationEvidence.phase = "FINAL";
  for (const market of Object.values(manifest.krxPublicationEvidence.markets) as Array<
    Record<string, unknown>
  >)
    Object.assign(market, {
      status: "PUBLISHED",
      lastPublishedDate: "2026-10-06",
      usableRows: 1,
      rawRows: 1,
    });
  manifest.csv = [{ file: "input.csv", sha256: sha(csv), bytes: Buffer.byteLength(csv) }];
  const manifestText = JSON.stringify(manifest);
  spec.manifestSha256 = sha(manifestText);
  spec.parts = [{ path: "input.csv", sha256: sha(csv) }];
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  await writeFile(path.join(directory, "collector-manifest.json"), manifestText);
  await writeFile(path.join(directory, "input.csv"), csv);
  await runDriveScreening(directory);
  const inputs = mocks.run.mock.calls[0]![1];
  expect(inputs[1].sourceRecord.validation_result.krPublication.supersedesPending).toEqual([
    {
      sourceId: prior.id,
      fileHash: prior.file_hash,
      dataHash: prior.data_hash,
      schemaHash: prior.schema_hash,
      asOfDate: "2026-10-06",
    },
  ]);
  expect(mocks.register).not.toHaveBeenCalled();
});

test("a compacted pending part is retired by its boundary even when the delta omits its history", async () => {
  const { validateSourceText, compareSourceRows } = await import("../src/lib/sourceData");
  const { recordFor } = await import("../scripts/source-registry-store");
  const { buildKrSourcePublication } = await import("../src/lib/krScreeningPublication.server");
  // The pending generation spans 2026-09-30~2026-10-06; the morning delta carries only the
  // latest session, exactly as the 120-session collector delta does against a compacted source.
  // The omitted history row is already resolved (exact official capitalization); only the
  // boundary date was still pending when the generation was published.
  const priorText =
    "symbol,name,market,type,date,close,volume,marketCapSource,marketCap\n" +
    "KOSPI,Index,INDEX,INDEX,2026-09-30,2480,0,,\n" +
    "KOSPI,Index,INDEX,INDEX,2026-10-06,2500,0,,\n" +
    "TEST,Synthetic,KOSPI,STOCK,2026-09-30,99,900,KRX_STOCK,90000000000\n" +
    "TEST,Synthetic,KOSPI,STOCK,2026-10-06,100,1000,KRX_PENDING_PUBLICATION,\n";
  const validation = await validateSourceText(priorText, "prior.csv");
  const raw = preliminarySource().source.validation_result.krPublication;
  const prior = recordFor({
    id: "prior-compacted-pending",
    userId: process.env["SUPABASE_USER_ID"]!,
    sourceType: "screening",
    origin: "github_action",
    storagePath: "prior.csv",
    validation,
    overlap: compareSourceRows([], []),
  });
  prior.validation_result = {
    ...prior.validation_result,
    krPublication: buildKrSourcePublication(raw, prior),
  };
  mocks.load.mockResolvedValue([
    {
      id: prior.id,
      fileHash: prior.file_hash,
      dataHash: prior.data_hash,
      schemaHash: prior.schema_hash,
      text: validation.canonicalCsv,
      validation: { ...validation, rows: [] },
      sourceRecord: prior,
    },
  ]);
  const csv =
    "symbol,name,market,type,date,close,volume,marketCapSource,marketCap\n" +
    "KOSPI,Index,INDEX,INDEX,2026-10-06,2500,0,,\n" +
    "TEST,Synthetic,KOSPI,STOCK,2026-10-06,100,1000,KRX_STOCK,100000000000\n";
  const manifest = JSON.parse(
    await readFile(path.join(directory, "collector-manifest.json"), "utf8"),
  );
  manifest.latestKrxPublicationPending = false;
  manifest.krxPublicationEvidence.phase = "FINAL";
  for (const market of Object.values(manifest.krxPublicationEvidence.markets) as Array<
    Record<string, unknown>
  >)
    Object.assign(market, {
      status: "PUBLISHED",
      lastPublishedDate: "2026-10-06",
      usableRows: 1,
      rawRows: 1,
    });
  manifest.csv = [{ file: "input.csv", sha256: sha(csv), bytes: Buffer.byteLength(csv) }];
  const manifestText = JSON.stringify(manifest);
  spec.manifestSha256 = sha(manifestText);
  spec.parts = [{ path: "input.csv", sha256: sha(csv) }];
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  await writeFile(path.join(directory, "collector-manifest.json"), manifestText);
  await writeFile(path.join(directory, "input.csv"), csv);
  await runDriveScreening(directory);
  const inputs = mocks.run.mock.calls[0]![1];
  expect(inputs[1].sourceRecord.validation_result.krPublication.supersedesPending).toEqual([
    {
      sourceId: prior.id,
      fileHash: prior.file_hash,
      dataHash: prior.data_hash,
      schemaHash: prior.schema_hash,
      asOfDate: "2026-10-06",
    },
  ]);
  // The omitted history row is still part of the calculation through the pending source itself.
  expect(inputs).toHaveLength(2);
  expect(inputs[0].text).toContain("2026-09-30");
});

test("a compacted pending part with unresolved historical pending rows is not retired by its boundary", async () => {
  const { validateSourceText, compareSourceRows } = await import("../src/lib/sourceData");
  const { recordFor } = await import("../scripts/source-registry-store");
  const { buildKrSourcePublication } = await import("../src/lib/krScreeningPublication.server");
  // The pending generation spans 2026-09-30~2026-10-06; the morning delta carries only the
  // latest session, exactly as the 120-session collector delta does against a compacted source.
  // The omitted history row still carries a pending marker, unlike the resolved-history
  // case above; the delta repairs only the boundary date.
  const priorText =
    "symbol,name,market,type,date,close,volume,marketCapSource,marketCap\n" +
    "KOSPI,Index,INDEX,INDEX,2026-09-30,2480,0,,\n" +
    "KOSPI,Index,INDEX,INDEX,2026-10-06,2500,0,,\n" +
    "TEST,Synthetic,KOSPI,STOCK,2026-09-30,99,900,KRX_PENDING_PUBLICATION,\n" +
    "TEST,Synthetic,KOSPI,STOCK,2026-10-06,100,1000,KRX_PENDING_PUBLICATION,\n";
  const validation = await validateSourceText(priorText, "prior.csv");
  const raw = preliminarySource().source.validation_result.krPublication;
  const prior = recordFor({
    id: "prior-compacted-pending-history",
    userId: process.env["SUPABASE_USER_ID"]!,
    sourceType: "screening",
    origin: "github_action",
    storagePath: "prior.csv",
    validation,
    overlap: compareSourceRows([], []),
  });
  prior.validation_result = {
    ...prior.validation_result,
    krPublication: buildKrSourcePublication(raw, prior),
  };
  mocks.load.mockResolvedValue([
    {
      id: prior.id,
      fileHash: prior.file_hash,
      dataHash: prior.data_hash,
      schemaHash: prior.schema_hash,
      text: validation.canonicalCsv,
      validation: { ...validation, rows: [] },
      sourceRecord: prior,
    },
  ]);
  const csv =
    "symbol,name,market,type,date,close,volume,marketCapSource,marketCap\n" +
    "KOSPI,Index,INDEX,INDEX,2026-10-06,2500,0,,\n" +
    "TEST,Synthetic,KOSPI,STOCK,2026-10-06,100,1000,KRX_STOCK,100000000000\n";
  const manifest = JSON.parse(
    await readFile(path.join(directory, "collector-manifest.json"), "utf8"),
  );
  manifest.latestKrxPublicationPending = false;
  manifest.krxPublicationEvidence.phase = "FINAL";
  for (const market of Object.values(manifest.krxPublicationEvidence.markets) as Array<
    Record<string, unknown>
  >)
    Object.assign(market, {
      status: "PUBLISHED",
      lastPublishedDate: "2026-10-06",
      usableRows: 1,
      rawRows: 1,
    });
  manifest.csv = [{ file: "input.csv", sha256: sha(csv), bytes: Buffer.byteLength(csv) }];
  const manifestText = JSON.stringify(manifest);
  spec.manifestSha256 = sha(manifestText);
  spec.parts = [{ path: "input.csv", sha256: sha(csv) }];
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  await writeFile(path.join(directory, "collector-manifest.json"), manifestText);
  await writeFile(path.join(directory, "input.csv"), csv);
  await runDriveScreening(directory);
  const inputs = mocks.run.mock.calls[0]![1];
  // Boundary coverage alone does not retire the source: the 2026-09-30 row still
  // carries a pending marker and the delta does not repair it, so no proof is derived
  // and the generation stays pending.
  expect(inputs[1].sourceRecord.validation_result.krPublication.supersedesPending).toBeUndefined();
  expect(inputs).toHaveLength(2);
  expect(inputs[0].text).toContain("2026-09-30");
});

async function injectedHistory(maxDate = "2026-10-05") {
  const { validateSourceText, compareSourceRows } = await import("../src/lib/sourceData");
  const { recordFor } = await import("../scripts/source-registry-store");
  const text = (await readFile(path.join(directory, "input.csv"), "utf8")).replaceAll(
    "2026-10-06",
    maxDate,
  );
  const validation = await validateSourceText(text, "baseline.csv");
  const source = recordFor({
    id: "injected-baseline",
    userId: process.env["SUPABASE_USER_ID"]!,
    sourceType: "screening",
    origin: "github_action",
    storagePath: "drive://immutable-baseline/baseline.csv",
    validation,
    overlap: compareSourceRows([], []),
  });
  return {
    inputs: [
      {
        id: source.id,
        fileName: "baseline.csv",
        bytes: Buffer.byteLength(text),
        savedAt: "2026-10-05T16:00:00Z",
        text,
        fileHash: validation.fileHash,
        dataHash: validation.dataHash,
        schemaHash: validation.schemaHash,
        validation,
        sourceRecord: source,
      },
    ],
    provenance: { kind: "VERIFIED_IMMUTABLE_DRIVE_HISTORY", baselineSha256: "verified-baseline" },
    beforePublish: vi.fn(),
  };
}

async function saveCheckpoint(mode = "drive") {
  Object.assign(spec, { mode, parents: [], expectedHeadHash: null });
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
}

test("injected history replaces registry loading and preserves baseline then delta ordering and provenance", async () => {
  await saveCheckpoint();
  const history = await injectedHistory();
  // Registry contains no date: continuity must come from the injected history.
  mocks.list.mockResolvedValue([]);
  await runDriveScreening(directory, false, history);
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(history.beforePublish).not.toHaveBeenCalled();
  const [args, inputs, provenance] = mocks.run.mock.calls[0]!;
  expect(args).not.toContain("--upload");
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toBe(history.inputs[0]);
  expect(inputs[1].sourceRecord.storage_bucket).toBe("google-drive");
  expect(inputs[1].sourceRecord.max_date).toBe("2026-10-06");
  expect(history.inputs).toHaveLength(1);
  expect(provenance).toMatchObject({
    ...history.provenance,
    historicalSources: [
      {
        id: history.inputs[0].id,
        fileHash: history.inputs[0].fileHash,
        dataHash: history.inputs[0].dataHash,
      },
    ],
  });
});

test("injected dry runs require checkpoints and actual baseline previous-session coverage", async () => {
  const history = await injectedHistory("2026-10-02");
  // A recent live registry record cannot fill a hole in the supplied baseline.
  mocks.list.mockResolvedValue([{ max_date: "2026-10-05" }]);
  for (const missing of ["parents", "expectedHeadHash"]) {
    await saveCheckpoint();
    delete spec[missing];
    await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
    await expect(runDriveScreening(directory, false, history)).rejects.toThrow(
      "Missing Drive input head checkpoint",
    );
  }
  await saveCheckpoint();
  mocks.head.mockResolvedValueOnce({ version: "changed" });
  await expect(runDriveScreening(directory, false, history)).rejects.toThrow("head changed");
  await expect(runDriveScreening(directory, false, history)).rejects.toThrow(
    "이전 거래일 2026-10-05",
  );
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(history.beforePublish).not.toHaveBeenCalled();
  const receipt = JSON.parse(
    await readFile(path.join(directory, "execution-receipt.json"), "utf8"),
  );
  expect(receipt).toMatchObject({ status: "FAILED", dashboardPublished: false });
});

test("injected history rejects raw Supabase source registration mode", async () => {
  await saveCheckpoint("supabase");
  const history = await injectedHistory();
  await expect(runDriveScreening(directory, true, history)).rejects.toThrow(
    "Drive history cannot register sources",
  );
  expect(mocks.list).not.toHaveBeenCalled();
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(history.beforePublish).not.toHaveBeenCalled();
});

test("injected publication delegates exact-generation authorization to the validated publisher", async () => {
  await saveCheckpoint("publish");
  const history = await injectedHistory();
  mocks.run.mockResolvedValue({
    run: { id: "calculated-run-not-collector-run" },
    outputDir: directory,
    summary: { krPublication: { phase: "PRELIMINARY" } },
  });
  mocks.publish.mockImplementation(async (request) => {
    expect(history.beforePublish).not.toHaveBeenCalled();
    expect(request.beforeWrite).toBe(history.beforePublish);
    request.beforeWrite("calculated-run-not-collector-run", "00000000-0000-4000-8000-000000000002");
    expect(history.beforePublish).toHaveBeenCalledExactlyOnceWith(
      "calculated-run-not-collector-run",
      "00000000-0000-4000-8000-000000000002",
    );
    return { roundTripVerified: true, sourceUploads: 0 };
  });
  await runDriveScreening(directory, false, history);
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.publish).toHaveBeenCalledTimes(1);
  expect(history.beforePublish.mock.invocationCallOrder[0]).toBeGreaterThan(
    mocks.run.mock.invocationCallOrder[0]!,
  );
  expect(history.beforePublish.mock.invocationCallOrder[0]).toBeGreaterThan(
    mocks.publish.mock.invocationCallOrder[0]!,
  );
  const receipt = JSON.parse(
    await readFile(path.join(directory, "execution-receipt.json"), "utf8"),
  );
  expect(receipt).toMatchObject({
    status: "COMPLETED",
    dashboardPublished: true,
    sourceUploads: 0,
  });
});

async function prepareMultidayDelta(omit?: { date: string; symbol?: string; zeroClose?: boolean }) {
  const dates = ["2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06"];
  const rows = ["symbol,name,market,type,date,close,volume,marketCapSource"];
  for (const date of dates) {
    for (const symbol of ["TEST", "OTHER", "KOSPI", "KOSDAQ"]) {
      const matches = omit?.date === date && (!omit.symbol || omit.symbol === symbol);
      if (matches && !omit.zeroClose) continue;
      const index = symbol === "KOSPI" || symbol === "KOSDAQ";
      rows.push(
        `${symbol},Synthetic,${index ? "INDEX" : "KOSPI"},${index ? "INDEX" : "STOCK"},${date},${matches && omit?.zeroClose ? 0 : 100},1000,${index ? "" : "KRX_PENDING_PUBLICATION"}`,
      );
    }
  }
  const csv = rows.join("\n") + "\n";
  const manifest = JSON.parse(
    await readFile(path.join(directory, "collector-manifest.json"), "utf8"),
  );
  manifest.requestedSymbols = ["TEST", "OTHER"];
  manifest.krxPublicationEvidence.calendar.sessions = dates;
  manifest.csv = [{ file: "input.csv", sha256: sha(csv), bytes: Buffer.byteLength(csv) }];
  const text = JSON.stringify(manifest);
  spec.manifestSha256 = sha(text);
  spec.parts = [{ path: "input.csv", sha256: sha(csv) }];
  await writeFile(path.join(directory, "collector-manifest.json"), text);
  await writeFile(path.join(directory, "input.csv"), csv);
  await saveCheckpoint();
}

test("a complete multiday delta bridges injected baseline through the previous trading session", async () => {
  const history = await injectedHistory("2026-09-30");
  await prepareMultidayDelta();
  await runDriveScreening(directory, false, history);
  expect(mocks.run).toHaveBeenCalledTimes(1);
  const inputs = mocks.run.mock.calls[0]![1];
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toBe(history.inputs[0]);
  expect(inputs[1].sourceRecord.min_date).toBe("2026-10-01");
  expect(inputs[1].sourceRecord.max_date).toBe("2026-10-06");
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
});

test("multiday delta rejects missing symbols, indexes, intermediate sessions and nonpositive closes before calculation", async () => {
  const history = await injectedHistory("2026-09-30");
  for (const omission of [
    { date: "2026-10-02", symbol: "OTHER" },
    { date: "2026-10-02", symbol: "KOSPI" },
    { date: "2026-10-02", symbol: "KOSDAQ" },
    { date: "2026-10-02" },
    { date: "2026-10-02", symbol: "OTHER", zeroClose: true },
  ]) {
    await prepareMultidayDelta(omission);
    await expect(runDriveScreening(directory, false, history)).rejects.toThrow(
      "이전 거래일 2026-10-02의 종목·지수 이력이 불완전합니다.",
    );
    const receipt = JSON.parse(
      await readFile(path.join(directory, "execution-receipt.json"), "utf8"),
    );
    expect(receipt).toMatchObject({ status: "FAILED", dashboardPublished: false });
  }
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(history.beforePublish).not.toHaveBeenCalled();
});

async function publishedSplitParent() {
  const { mkdir, copyFile } = await import("node:fs/promises");
  const { stableCacheJson } = await import("../src/lib/screeningCacheContract");
  const { buildKrSourcePublication } = await import("../src/lib/krScreeningPublication.server");
  const history = await injectedHistory("2026-10-06");
  const prior = history.inputs[0]!.sourceRecord;
  prior.validation_result = {
    ...prior.validation_result,
    krPublication: buildKrSourcePublication(
      preliminarySource().source.validation_result.krPublication,
      prior,
    ),
  };
  const manifest = JSON.parse(
    await readFile(path.join(directory, "collector-manifest.json"), "utf8"),
  );
  manifest.latestKrxPublicationPending = false;
  manifest.krxPublicationEvidence.phase = "FINAL";
  for (const market of Object.values(manifest.krxPublicationEvidence.markets) as Record<
    string,
    unknown
  >[])
    Object.assign(market, {
      status: "PUBLISHED",
      lastPublishedDate: "2026-10-06",
      usableRows: 1,
      rawRows: 1,
    });
  const header = "symbol,name,market,type,date,close,volume,marketCapSource,marketCap\n";
  const files = [
    header + "KOSPI,Index,INDEX,INDEX,2026-10-06,2500,0,,\n",
    header + "TEST,Synthetic,KOSPI,STOCK,2026-10-06,100,1000,KRX_STOCK,100000000000\n",
  ];
  manifest.csv = files.map((csv, i) => ({
    file: `part-${i}.csv`,
    sha256: sha(csv),
    bytes: Buffer.byteLength(csv),
  }));
  Object.assign(spec, {
    mode: "publish",
    parents: [],
    expectedHeadHash: null,
    manifestSha256: sha(JSON.stringify(manifest)),
    parts: manifest.csv.map((p: { file: string; sha256: string }) => ({
      path: p.file,
      sha256: p.sha256,
    })),
  });
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  await writeFile(path.join(directory, "collector-manifest.json"), JSON.stringify(manifest));
  for (let i = 0; i < files.length; i++)
    await writeFile(path.join(directory, `part-${i}.csv`), files[i]!);
  await runDriveScreening(directory, false, history);
  const sources = structuredClone(mocks.publish.mock.calls[0]![0].sources);
  expect(sources[0].record.validation_result.krPublication.supersedesPending).toHaveLength(1);
  const parentDir = path.join(directory, "parent-000");
  await mkdir(parentDir);
  for (const name of ["input.json", "collector-manifest.json", "part-0.csv", "part-1.csv"])
    await copyFile(path.join(directory, name), path.join(parentDir, name));
  const head = {
    version: "drive-input-head-v1",
    drivePublication: {
      version: "drive-result-publication-v1",
      baseFingerprint: sha("historical-baseline"),
      asOfDate: "2026-10-06",
      phase: "FINAL",
      sources,
    },
  };
  mocks.head.mockResolvedValue(head);
  manifest.runId = "current-run-index-only";
  manifest.csv = manifest.csv.slice(0, 1);
  Object.assign(spec, {
    runId: manifest.runId,
    parents: ["parent-000"],
    expectedHeadHash: sha(stableCacheJson(head)),
    manifestSha256: sha(JSON.stringify(manifest)),
    parts: (spec.parts as unknown[]).slice(0, 1),
  });
  await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
  await writeFile(path.join(directory, "collector-manifest.json"), JSON.stringify(manifest));
  mocks.run.mockClear();
  mocks.publish.mockClear();
  history.beforePublish.mockClear();
  return { history, head, sources };
}

test.each(["drive", "publish"])(
  "%s calculation preserves published across-part parent repairs before scoring",
  async (mode) => {
    const { classifyKrScreeningPublication } = await import("../src/lib/krScreeningPublication");
    const { history, sources } = await publishedSplitParent();
    spec.mode = mode;
    await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
    await runDriveScreening(directory, false, history);
    const inputs = mocks.run.mock.calls[0]![1];
    expect(
      classifyKrScreeningPublication(
        inputs.map((i: (typeof history.inputs)[number]) => i.sourceRecord),
        "2026-10-06",
      ).phase,
    ).toBe("FINAL");
    expect(inputs[1].sourceRecord.validation_result).toEqual(sources[0].record.validation_result);
    expect(
      inputs[3].sourceRecord.validation_result.krPublication.supersedesPending,
    ).toBeUndefined();
    if (mode === "publish")
      expect(mocks.publish.mock.calls[0]![0].sources.slice(0, 2)).toEqual(sources);
  },
);

test.each(["missing", "reordered", "archive", "duplicate", "bytes", "manifest", "current-borrow"])(
  "invalid %s parent fails before calculation and publication",
  async (mutation) => {
    const { history } = await publishedSplitParent();
    const p = path.join(directory, "parent-000/input.json");
    const parent = JSON.parse(await readFile(p, "utf8"));
    if (mutation === "missing") parent.parts.pop();
    if (mutation === "reordered") parent.parts.reverse();
    if (mutation === "archive") parent.archiveSha256 = sha("modified");
    if (mutation === "manifest") {
      const file = path.join(directory, "parent-000/collector-manifest.json");
      const manifest = JSON.parse(await readFile(file, "utf8"));
      manifest.extraChangedField = "not the published manifest";
      await writeFile(file, JSON.stringify(manifest));
      parent.manifestSha256 = sha(JSON.stringify(manifest));
    }
    if (mutation === "duplicate") spec.parents = ["parent-000", "parent-000"];
    if (mutation === "bytes")
      await writeFile(path.join(directory, "parent-000/part-0.csv"), "changed");
    if (mutation === "current-borrow") spec.parents = [];
    await writeFile(p, JSON.stringify(parent));
    await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
    await expect(runDriveScreening(directory, false, history)).rejects.toThrow();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(history.beforePublish).not.toHaveBeenCalled();
  },
);

test.each(["drive", "publish"])(
  "%s exact current archive already in the published parents is idempotent",
  async (mode) => {
    const { copyFile } = await import("node:fs/promises");
    const { classifyKrScreeningPublication } = await import("../src/lib/krScreeningPublication");
    const { history, sources } = await publishedSplitParent();
    const checkpoint = { parents: spec.parents, expectedHeadHash: spec.expectedHeadHash };
    spec = JSON.parse(await readFile(path.join(directory, "parent-000/input.json"), "utf8"));
    Object.assign(spec, checkpoint, { mode });
    await writeFile(path.join(directory, "input.json"), JSON.stringify(spec));
    await copyFile(
      path.join(directory, "parent-000/collector-manifest.json"),
      path.join(directory, "collector-manifest.json"),
    );
    await runDriveScreening(directory, false, history);
    const inputs = mocks.run.mock.calls[0]![1];
    expect(inputs).toHaveLength(3);
    expect(
      classifyKrScreeningPublication(
        inputs.map((i: (typeof history.inputs)[number]) => i.sourceRecord),
        "2026-10-06",
      ).phase,
    ).toBe("FINAL");
    if (mode === "publish") expect(mocks.publish.mock.calls[0]![0].sources).toEqual(sources);
  },
);

async function preparePendingVkospiRun(options?: {
  edit?: (manifest: Record<string, unknown>) => void;
  mode?: "drive" | "publish";
}) {
  const manifest = JSON.parse(
    await readFile(path.join(directory, "collector-manifest.json"), "utf8"),
  );
  manifest.vkospiEvidence = pendingVkospiFixture().manifest.vkospiEvidence;
  options?.edit?.(manifest);
  const stockCsv = await readFile(path.join(directory, "input.csv"), "utf8");
  const vkCsv =
    "symbol,name,market,securityType,date,open,high,low,close,priceSource\n" +
    "VKOSPI,코스피 200 변동성지수,INDEX,INDEX,2026-10-02,46,46,45,45.5,DATA_GO_KR_DERIVATION_INDEX\n" +
    "VKOSPI,코스피 200 변동성지수,INDEX,INDEX,2026-10-05,46,46,44,44.17,DATA_GO_KR_DERIVATION_INDEX\n";
  manifest.csv = [
    { file: "input.csv", sha256: sha(stockCsv), bytes: Buffer.byteLength(stockCsv) },
    { file: "vkospi.csv", sha256: sha(vkCsv), bytes: Buffer.byteLength(vkCsv) },
  ];
  const text = JSON.stringify(manifest);
  spec.manifestSha256 = sha(text);
  spec.parts = [
    { path: "input.csv", sha256: sha(stockCsv) },
    { path: "vkospi.csv", sha256: sha(vkCsv) },
  ];
  await writeFile(path.join(directory, "collector-manifest.json"), text);
  await writeFile(path.join(directory, "vkospi.csv"), vkCsv);
  await saveCheckpoint(options?.mode ?? "drive");
}

test("pending VKOSPI part with collector evidence is accepted at its previous-session date", async () => {
  const history = await injectedHistory("2026-10-05");
  await preparePendingVkospiRun();
  await runDriveScreening(directory, false, history);
  expect(mocks.run).toHaveBeenCalledTimes(1);
  const inputs = mocks.run.mock.calls[0]![1];
  const vk = inputs.find((i: { fileName: string }) => i.fileName === "vkospi.csv");
  expect(vk.sourceRecord).toMatchObject({ max_date: "2026-10-05", storage_bucket: "google-drive" });
  expect(vk.sourceRecord.validation_result.krPublication).toMatchObject({
    phase: "PRELIMINARY",
    asOfDate: "2026-10-05",
    pendingPart: "VKOSPI",
  });
  const stock = inputs.find((i: { fileName: string }) => i.fileName === "input.csv");
  expect(stock.sourceRecord.validation_result.krPublication).toMatchObject({
    phase: "PRELIMINARY",
    asOfDate: "2026-10-06",
  });
  expect(stock.sourceRecord.validation_result.krPublication.pendingPart).toBeUndefined();
});

test("a VKOSPI part without matching collector evidence fails before calculation", async () => {
  const history = await injectedHistory("2026-10-05");
  await preparePendingVkospiRun({
    edit: (manifest) => {
      (manifest["vkospiEvidence"] as { rows: number }).rows = 3;
    },
  });
  await expect(runDriveScreening(directory, false, history)).rejects.toThrow(
    "latest-session evidence mismatch",
  );
  expect(mocks.run).not.toHaveBeenCalled();
});

test("publish mode carries the pending VKOSPI source through drivePublicationSources", async () => {
  const history = await injectedHistory("2026-10-05");
  await preparePendingVkospiRun({ mode: "publish" });
  mocks.run.mockResolvedValue({
    outputDir: directory,
    run: { id: "synthetic-engine-run" },
    summary: { krPublication: { phase: "PRELIMINARY" } },
  });
  await runDriveScreening(directory, false, history);
  const request = mocks.publish.mock.calls[0]![0];
  const vk = request.sources.find((s: { csvFile: string }) => s.csvFile === "vkospi.csv");
  expect(vk.record.validation_result.krPublication).toMatchObject({
    pendingPart: "VKOSPI",
    asOfDate: "2026-10-05",
  });
  const { drivePublicationSources } = await import("../src/lib/driveResultPublication");
  const proof = {
    version: "drive-result-publication-v1",
    baseFingerprint: sha("base"),
    asOfDate: "2026-10-06",
    phase: "PRELIMINARY",
    sources: request.sources,
  };
  const combined = await drivePublicationSources(
    proof,
    [],
    sha("base"),
    "2026-10-06",
    "PRELIMINARY",
  );
  expect(combined).toHaveLength(request.sources.length);
  const tampered = structuredClone(request.sources);
  tampered.find(
    (s: { csvFile: string }) => s.csvFile === "vkospi.csv",
  ).record.validation_result.krPublication.pendingPart = "KOSPI";
  await expect(
    drivePublicationSources(
      { ...proof, sources: tampered },
      [],
      sha("base"),
      "2026-10-06",
      "PRELIMINARY",
    ),
  ).rejects.toThrow("pending part");
});

test("FINAL Drive input retires a prior pending VKOSPI part by its boundary rows", async () => {
  const { validateSourceText, compareSourceRows } = await import("../src/lib/sourceData");
  const { recordFor } = await import("../scripts/source-registry-store");
  const { buildKrSourcePublication } = await import("../src/lib/krScreeningPublication.server");
  const { classifyKrScreeningPublication } = await import("../src/lib/krScreeningPublication");
  const priorCsv =
    "symbol,name,market,type,date,close,volume,marketCapSource\n" +
    "VKOSPI,코스피 200 변동성지수,INDEX,INDEX,2026-10-02,45.5,0,\n" +
    "VKOSPI,코스피 200 변동성지수,INDEX,INDEX,2026-10-05,44.17,0,\n";
  const validation = await validateSourceText(priorCsv, "prior-vkospi.csv");
  const pending = pendingVkospiFixture();
  const prior = recordFor({
    id: "prior-vkospi-pending",
    userId: process.env["SUPABASE_USER_ID"]!,
    sourceType: "screening",
    origin: "github_action",
    storagePath: "drive://prior/vkospi.csv",
    validation,
    overlap: compareSourceRows([], []),
  });
  prior.validation_result = {
    ...prior.validation_result,
    krPublication: buildKrSourcePublication(pending.request, prior, validation.rows),
  };
  expect(prior.validation_result.krPublication).toMatchObject({
    pendingPart: "VKOSPI",
    asOfDate: "2026-10-05",
  });
  const history = {
    inputs: [
      {
        id: prior.id,
        fileName: "prior-vkospi.csv",
        bytes: priorCsv.length,
        savedAt: "2026-10-05T16:00:00Z",
        text: validation.canonicalCsv,
        fileHash: prior.file_hash,
        dataHash: prior.data_hash,
        schemaHash: prior.schema_hash,
        validation: { ...validation, rows: [] },
        sourceRecord: prior,
      },
    ],
    provenance: { kind: "VERIFIED_IMMUTABLE_DRIVE_HISTORY", baselineSha256: "verified-baseline" },
    beforePublish: vi.fn(),
  };
  const csv =
    "symbol,name,market,type,date,close,volume,marketCapSource,marketCap\n" +
    "KOSPI,Index,INDEX,INDEX,2026-10-06,2500,0,,\n" +
    "VKOSPI,코스피 200 변동성지수,INDEX,INDEX,2026-10-05,44.17,0,,\n" +
    "VKOSPI,코스피 200 변동성지수,INDEX,INDEX,2026-10-06,43.5,0,,\n" +
    "TEST,Synthetic,KOSPI,STOCK,2026-10-06,100,1000,KRX_STOCK,100000000000\n";
  const manifest = JSON.parse(
    await readFile(path.join(directory, "collector-manifest.json"), "utf8"),
  );
  manifest.latestKrxPublicationPending = false;
  manifest.latestKrxPendingDate = null;
  manifest.krxPublicationEvidence.phase = "FINAL";
  for (const market of Object.values(manifest.krxPublicationEvidence.markets) as Array<
    Record<string, unknown>
  >)
    Object.assign(market, {
      status: "PUBLISHED",
      lastPublishedDate: "2026-10-06",
      usableRows: 1,
      rawRows: 1,
    });
  manifest.csv = [{ file: "input.csv", sha256: sha(csv), bytes: Buffer.byteLength(csv) }];
  const manifestText = JSON.stringify(manifest);
  spec.manifestSha256 = sha(manifestText);
  spec.parts = [{ path: "input.csv", sha256: sha(csv) }];
  await saveCheckpoint();
  await writeFile(path.join(directory, "collector-manifest.json"), manifestText);
  await writeFile(path.join(directory, "input.csv"), csv);
  await runDriveScreening(directory, false, history);
  const inputs = mocks.run.mock.calls[0]![1];
  const finalInput = inputs.find((i: { fileName: string }) => i.fileName === "input.csv");
  expect(finalInput.sourceRecord.validation_result.krPublication.supersedesPending).toEqual([
    {
      sourceId: prior.id,
      fileHash: prior.file_hash,
      dataHash: prior.data_hash,
      schemaHash: prior.schema_hash,
      asOfDate: "2026-10-05",
    },
  ]);
  expect(
    classifyKrScreeningPublication(
      inputs.flatMap((i: { sourceRecord?: unknown }) => (i.sourceRecord ? [i.sourceRecord] : [])),
      "2026-10-06",
    ).phase,
  ).toBe("FINAL");
});
