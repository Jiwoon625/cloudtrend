import { verifiedCalculationEngineIdentity } from "./screening-engine-identity";
import { latestSignalConfig } from "../src/lib/signalJournal.server";
import { runSignalJournalStage } from "../src/lib/signalJournalStage";
import { publishKrSignalJournal } from "../src/lib/krSignalJournal.server";
import { initialScreeningStages } from "../src/lib/screeningStages";
import { saveScreeningStages } from "../src/lib/screeningStages.server";
import { applyKrScreeningPublication } from "../src/lib/krScreeningPublication";
import { verifyKrScreeningPublication } from "../src/lib/krScreeningPublication.server";
import { loadOperationalIndex } from "../src/lib/operationalUnderlyingIndex.server";
import { OPERATIONAL_INDEX_START } from "../src/lib/operationalUnderlyingIndex";
import { screeningPublicationAnalysis } from "../src/lib/screeningPublicationAnalysis";
import { screeningInputIdentity } from "../src/lib/screeningInputIdentity";
import { hydrateScreeningSnapshot } from "../src/lib/screeningSnapshotStorage";
import { completeScreeningPublication } from "../src/lib/screeningPublication.server";
import { MODEL_ACCOUNTING_START } from "../src/lib/ledger/modelSeries";
import { memory } from "./screening-memory";
import { logStage } from "../src/lib/pipelineStageLog";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { buildScreeningSummary } from "../src/lib/analysisRunBundle";
import { appendEtfReportEvidence, etfReportScoreSummary } from "../src/lib/etfReportScore";
import { runCurrentScreening } from "../src/lib/currentScreening";
import { computeDatasetDataStatus } from "../src/lib/datasetDataStatus";
import { parseManualMarketDataWithReferences as parseManualMarketData } from "../src/lib/krxReviewReferenceParser";
import {
  DEFAULT_SCORING_CONFIG,
  mergeScoringConfig,
  type ScoringConfig,
} from "../src/lib/engine/scoring";
import { ADDITIONAL_STOCK_SECTOR_COUNT } from "../src/lib/engine/additionalStockSectorMaster";
import { REVIEWED_STOCK_SECTOR_COUNT } from "../src/lib/engine/stockSectorMaster";
import {
  latestSourceRegistration,
  buildSnapshot,
  persistScreeningSnapshot,
  type ScreeningSnapshot,
} from "../src/lib/screeningSnapshot";
import {
  analysisRunKey,
  codeVersion,
  findReusableRun,
  requestedBy,
  saveRunRecord,
  sha256,
  trustedSupabaseClient,
  uploadJson,
} from "./analysis-run-store";
import { loadAnalysisSourceInputs, type LoadedSourceInput } from "./source-registry-store";
import { publishRecentPrices, warmRecentCharts } from "../src/lib/instrumentChartStore.server";
import { writeScreeningJson, uploadScreeningJsonFile } from "./screening-json-file";
import { persistWebScreeningCaches } from "./web-screening-cache-store";

interface Options {
  supabaseUserId: string;
  configPath: string | null;
  outputRoot: string;
  upload: boolean;
  force: boolean;
}

function usage(): never {
  throw new Error(
    [
      "Usage:",
      "  npm run screening:run -- --supabase-user-id <uuid> [--upload]",
      "Options:",
      "  --config <path>   optional partial/full scoring config JSON",
      "  --output <dir>    default: analysis-runs",
      "  --force           do not reuse a completed identical run",
    ].join("\n"),
  );
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    supabaseUserId: "",
    configPath: null,
    outputRoot: "analysis-runs",
    upload: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--supabase-user-id") options.supabaseUserId = argv[++i] ?? usage();
    else if (arg === "--config") options.configPath = argv[++i] ?? usage();
    else if (arg === "--output") options.outputRoot = argv[++i] ?? usage();
    else if (arg === "--upload") options.upload = true;
    else if (arg === "--force") options.force = true;
    else usage();
  }
  if (!/^[0-9a-f-]{36}$/i.test(options.supabaseUserId)) usage();
  return options;
}

async function loadConfig(
  configPath: string | null,
  client: ReturnType<typeof trustedSupabaseClient>,
  owner: string,
): Promise<ScoringConfig> {
  if (!configPath)
    return mergeScoringConfig((await latestSignalConfig(client, owner)) ?? DEFAULT_SCORING_CONFIG);
  return mergeScoringConfig(JSON.parse(await readFile(configPath, "utf8")));
}

async function loadPreviousSnapshot(
  client: ReturnType<typeof trustedSupabaseClient>,
  userId: string,
  currentDate: string,
): Promise<ScreeningSnapshot | null> {
  const { data, error } = await client
    .from("screening_history")
    .select("snapshot")
    .eq("user_id", userId)
    .lt("date", currentDate)
    .order("date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`이전 스크리닝 이력 조회 실패: ${error.message}`);
  return data?.snapshot ? hydrateScreeningSnapshot(data.snapshot) : null;
}

function parseInputs(inputs: Awaited<ReturnType<typeof loadAnalysisSourceInputs>>) {
  memory("parse-start");
  const parsed = parseManualMarketData(inputs.map((input) => input.text));
  memory("parse-end");
  logStage("screening-inputs-parsed", { sources: inputs.length });
  return parsed;
}

function analyzeInputs(
  inputs: Awaited<ReturnType<typeof loadAnalysisSourceInputs>>,
  config: ScoringConfig,
  parsed = parseInputs(inputs),
) {
  const result = runCurrentScreening(parsed.dataset, config);
  memory("analysis-end");
  logStage("screening-analysis-completed", {
    rows: result.analysis.rows.length,
    asOfDate: result.analysis.asOfDate,
  });
  return { ...result, stats: parsed.stats, journalDataset: parsed.dataset };
}

function releaseSourcePayloads(inputs: Awaited<ReturnType<typeof loadAnalysisSourceInputs>>) {
  for (const input of inputs) {
    input.text = "";
    input.validation.canonicalCsv = "";
    input.validation.rows = [];
  }
}

export async function runScreening(
  argv = process.argv.slice(2),
  providedInputs?: LoadedSourceInput[],
  inputProvenance?: Record<string, unknown>,
) {
  memory("start");
  const options = parseArgs(argv);
  if (providedInputs && options.upload)
    throw new Error(
      "Direct Drive inputs are calculation-only; use the Supabase mode to publish the dashboard.",
    );
  const client = trustedSupabaseClient();
  const [inputs, config] = await Promise.all([
    providedInputs
      ? Promise.resolve(providedInputs)
      : loadAnalysisSourceInputs(client, options.supabaseUserId, "screening", { compact: true }),
    loadConfig(options.configPath, client, options.supabaseUserId),
  ]);

  const krPublication = await verifyKrScreeningPublication(
    client,
    options.supabaseUserId,
    inputs.flatMap((input) => (input.sourceRecord ? [input.sourceRecord] : [])),
    inputs.map((input) => input.text),
  );
  const preliminary = krPublication.phase === "PRELIMINARY";
  memory("inputs-loaded");
  logStage("screening-inputs-loaded", { sources: inputs.length, preliminary });
  const currentCodeVersion = codeVersion();
  const dataVersion = `sha256:${sha256(
    inputs
      .map((input) => input.dataHash)
      .sort()
      .join("\n"),
  )}`;
  const sourceDates = inputs.map((input) => input.validation.stats?.maxDate);
  const inputDate = sourceDates
    .filter((date): date is string => typeof date === "string")
    .sort()
    .at(-1);
  // Installation is mutable even when code, data and scoring config are unchanged.
  // Resolve the actual owner provider before any prospective reuse, without running the engine.
  // Unknown dates also fail closed through parsing; verified pre-start reuse stays inexpensive.
  const parsedForReuse =
    !inputDate || sourceDates.some((date) => !date) || inputDate >= OPERATIONAL_INDEX_START
      ? parseInputs(inputs)
      : undefined;
  const operationalIndexForReuse = parsedForReuse
    ? await loadOperationalIndex(
        client,
        options.supabaseUserId,
        parsedForReuse.dataset,
        new Date().toISOString(),
      )
    : undefined;
  const runIdentity = {
    kind: "SCREENING" as const,
    codeVersion: currentCodeVersion,
    dataVersion,
    config,
    ...(preliminary ? { krPublication } : {}),
    ...(parsedForReuse
      ? {
          // Use the publication contract's ordered source precedence, not sorted dataVersion alone.
          screeningInput: screeningInputIdentity(
            inputs.flatMap((input) => (input.sourceRecord ? [input.sourceRecord] : [])),
            config,
            operationalIndexForReuse,
            {
              dataHash: inputs.at(-1)?.dataHash ?? null,
              schemaHash: inputs.at(-1)?.schemaHash ?? null,
              savedAt: inputs.at(-1)?.savedAt ?? null,
              chars: inputs.at(-1)?.text.length ?? null,
            },
          ),
        }
      : {}),
  };
  const runKey = analysisRunKey(runIdentity);
  if (!options.force) {
    const reusable = await findReusableRun(client, options.supabaseUserId, "SCREENING", runKey);
    const reusableDate = parsedForReuse?.dataset.asOfDate ?? reusable?.as_of_date ?? inputDate;
    // Uploaded runs also check the independent daily signal journal for missing sessions.
    if (
      reusable &&
      (preliminary || !options.upload || (reusableDate && reusableDate < MODEL_ACCOUNTING_START))
    ) {
      process.stdout.write(`${JSON.stringify({ reused: true, run: reusable }, null, 2)}\n`);
      return;
    }
  }

  const engineIdentity = await verifiedCalculationEngineIdentity();
  const {
    analysis: engineAnalysis,
    dataset,
    journalDataset,
    stats,
  } = analyzeInputs(inputs, config, parsedForReuse);
  const operationalIndex = parsedForReuse
    ? operationalIndexForReuse
    : await loadOperationalIndex(client, options.supabaseUserId, dataset, new Date().toISOString());
  const analysis = applyKrScreeningPublication(
    screeningPublicationAnalysis(engineAnalysis, dataset, config, operationalIndex),
    krPublication,
  );
  const sourceRegisteredAt = latestSourceRegistration(
    inputs.flatMap((input) => (input.sourceRecord ? [input.sourceRecord] : [])),
    analysis.asOfDate,
  );
  const createdAt = new Date().toISOString();
  const runId = `${createdAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${dataVersion.slice(7, 15)}`;
  const coreSnapshot = buildSnapshot(analysis, sourceRegisteredAt, runId);
  // Keep the representative screen and immutable execution archive.
  const previous = await loadPreviousSnapshot(client, options.supabaseUserId, coreSnapshot.date);
  const pipelineStatus = initialScreeningStages(preliminary);
  const summary = {
    pipelineStatus,
    ...buildScreeningSummary(analysis, coreSnapshot, previous),
    ...(preliminary ? { krPublication } : {}),
    etfScoreContinuity: etfReportScoreSummary(analysis.rows, analysis.asOfDate),
  };
  // Grade-change arrays retain core entries; report sidecars belong only to the archive.
  const snapshot = appendEtfReportEvidence(coreSnapshot, analysis);
  const resultPath = `${options.supabaseUserId}/results/screening/${runId}.json`;
  const run = {
    id: runId,
    kind: "SCREENING" as const,
    createdAt,
    engineVersion: `CloudTrend ${analysis.strategyVersion}`,
    codeVersion: currentCodeVersion,
    dataVersion,
    runKey,
  };
  // 데이터 상태 화면은 이 계산에서 이미 메모리에 있는 데이터셋으로 요약을 만든다.
  // 홈페이지는 이 요약만 읽으므로 원천 CSV를 다시 내려받지 않는다(게시 시 세대에 묶임).
  // 시장 데이터셋이 없는 계산(부분 픽스처·도구용 호출)은 요약을 만들지 않고, 게시 단계가
  // 이 요약을 필수로 확인하므로 실제 게시 실행에서는 빠질 수 없다.
  const dataStatus =
    Array.isArray(dataset?.instruments) && Array.isArray(dataset?.tradeDates)
      ? computeDatasetDataStatus(dataset, config)
      : null;
  const bundle = {
    schemaVersion: 1 as const,
    engineIdentity,
    run,
    data: {
      ...(inputProvenance ? { inputProvenance } : {}),
      source: inputs.some((input) => input.sourceRecord)
        ? ("SUPABASE_SOURCE_REGISTRY" as const)
        : ("SUPABASE_KR" as const),
      sources: inputs.map((input) => ({
        id: input.id,
        objectPath: input.sourceRecord?.storage_path ?? `${options.supabaseUserId}/kr.json`,
        fileName: input.fileName,
        savedAt: input.savedAt,
        bytes: input.bytes,
        fileHash: input.fileHash,
        dataHash: input.dataHash,
        schemaHash: input.schemaHash,
      })),
      fileName: inputs.at(-1)?.fileName ?? null,
      savedAt: inputs.at(-1)?.savedAt ?? null,
      bytes: inputs.reduce((sum, input) => sum + input.bytes, 0),
      asOfDate: analysis.asOfDate,
      stats,
      sectorMapping: {
        reviewedSymbols: REVIEWED_STOCK_SECTOR_COUNT,
        additionalSymbols: ADDITIONAL_STOCK_SECTOR_COUNT,
        sourceColumnOverridesRepositoryMapping: true,
      },
    },
    config,
    summary,
    result: analysis,
    ...(dataStatus ? { dataStatus } : {}),
  };

  const outputDir = path.resolve(options.outputRoot, `screening-${runId}`);
  await mkdir(outputDir, { recursive: true });
  memory("bundle-write-start");
  const bundleFile = path.join(outputDir, "screening-bundle.json");
  await writeScreeningJson(bundleFile, bundle);
  await writeFile(path.join(outputDir, "screening-summary.json"), JSON.stringify(summary, null, 2));

  memory("bundle-write-end");
  let webCache: Awaited<ReturnType<typeof persistWebScreeningCaches>> | null = null;
  if (options.upload) {
    if (!preliminary) await persistScreeningSnapshot(client, options.supabaseUserId, snapshot);

    memory("cache-publish-start");
    webCache = await persistWebScreeningCaches({
      engineIdentity,
      client,
      userId: options.supabaseUserId,
      inputs,
      config,
      analysis,
      snapshot,
      previous,
    });

    memory("cache-publish-end");
    logStage("screening-cache-published");
    await saveScreeningStages(client, options.supabaseUserId, runId, pipelineStatus);
    if (!preliminary) {
      await runSignalJournalStage(
        pipelineStatus,
        () => saveScreeningStages(client, options.supabaseUserId, runId, pipelineStatus),
        () =>
          publishKrSignalJournal(client, options.supabaseUserId, {
            dataset: journalDataset,
            config,
            snapshot,
            sourceHash: dataVersion,
          }),
      );
      await completeScreeningPublication(client, options.supabaseUserId, webCache);
      pipelineStatus.publication = "COMPLETED";
    } else {
      // 예비자료도 대시보드 캐시는 게시됐으므로 publication은 완료다.
      // 금융 부수효과(신호 저널·확정 이력)만 건너뛴다.
      pipelineStatus.publication = "COMPLETED";
      process.stdout.write(
        `${JSON.stringify({ krPublication, financialSideEffects: "SKIPPED" })}\n`,
      );
    }
    await saveScreeningStages(client, options.supabaseUserId, runId, pipelineStatus);
    await writeScreeningJson(bundleFile, bundle);
    await writeFile(
      path.join(outputDir, "screening-summary.json"),
      JSON.stringify(summary, null, 2),
    );
    releaseSourcePayloads(inputs);
    await Promise.all([
      uploadScreeningJsonFile(client, resultPath, bundleFile),
      uploadJson(client, `${options.supabaseUserId}/results/screening/latest.json`, {
        run,
        resultPath,
        summary,
      }),
      saveRunRecord(client, {
        id: `screening-${runId}`,
        user_id: options.supabaseUserId,
        kind: "SCREENING",
        status: "COMPLETED",
        run_key: runKey,
        requested_by: requestedBy(),
        code_version: currentCodeVersion,
        data_version: dataVersion,
        config: config as unknown as Record<string, unknown>,
        summary,
        as_of_date: analysis.asOfDate,
        result_path: resultPath,
        created_at: createdAt,
        completed_at: new Date().toISOString(),
        error: null,
      }),
    ]);
  }

  releaseSourcePayloads(inputs);
  memory("publish-end");
  logStage("screening-published", { upload: options.upload });
  if (options.upload && webCache && !preliminary) {
    logStage("screening-recent-charts-starting");
    try {
      const ctx = { dataset, analysis, config, operationalIndex };
      await publishRecentPrices(
        client,
        options.supabaseUserId,
        webCache.inputFingerprint,
        webCache.resultDigest,
        ctx,
      );
      await warmRecentCharts(client, options.supabaseUserId, webCache, ctx);
      logStage("screening-recent-charts-prepared");
    } catch (error) {
      logStage("screening-recent-charts-failed", {
        error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      });
      process.stderr.write(
        `차트 사전 준비 실패 (스크리닝 결과는 저장됨): ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  memory("charts-end");
  logStage("screening-finished");
  process.stdout.write(
    `${JSON.stringify({ reused: false, run, outputDir, resultPath: options.upload ? resultPath : null, webCache, summary }, null, 2)}\n`,
  );
  if (providedInputs) return { run, outputDir, summary };
}

if (!process.env["VITEST"] && path.basename(process.argv[1] ?? "") === "run-screening.ts")
  runScreening().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
