import process from "node:process";

const processStartedAt = Date.now();
let lastStageAt = processStartedAt;

const mib = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

/**
 * One-line, always-on stage timing and memory trace for the long `calculate` workflow step.
 * Without it the step is silent for tens of minutes between screening output and chart
 * verification, so a failure does not show which stage spent the time or memory.
 * Only elapsed time and memory sizes are emitted; callers add bounded, non-secret details.
 */
export function logStage(stage: string, details: Record<string, unknown> = {}) {
  const now = Date.now();
  const memory = process.memoryUsage();
  const record = {
    event: "pipeline-stage",
    stage,
    elapsedMs: now - processStartedAt,
    stageMs: now - lastStageAt,
    rssMiB: mib(memory.rss),
    heapUsedMiB: mib(memory.heapUsed),
    heapTotalMiB: mib(memory.heapTotal),
    externalMiB: mib(memory.external),
    maxRssMiB: mib(process.resourceUsage().maxRSS * 1024),
    ...details,
  };
  lastStageAt = now;
  process.stderr.write(`${JSON.stringify(record)}\n`);
}
