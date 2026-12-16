import { expect, test, vi } from "vitest";
import { logStage } from "../src/lib/pipelineStageLog";

test("pipeline stage log emits one JSON line with elapsed time and memory", () => {
  const writes: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write);
  try {
    logStage("unit-test-stage", { detail: 42 });
  } finally {
    spy.mockRestore();
  }
  expect(writes).toHaveLength(1);
  expect(writes[0]!.endsWith("\n")).toBe(true);
  const record = JSON.parse(writes[0]!) as Record<string, unknown>;
  expect(record).toMatchObject({
    event: "pipeline-stage",
    stage: "unit-test-stage",
    detail: 42,
  });
  expect(record["elapsedMs"]).toBeGreaterThanOrEqual(0);
  expect(record["stageMs"]).toBeGreaterThanOrEqual(0);
  expect(record["rssMiB"]).toBeGreaterThan(0);
  expect(record["heapUsedMiB"]).toBeGreaterThan(0);
  expect(record["maxRssMiB"]).toBeGreaterThan(0);
});
