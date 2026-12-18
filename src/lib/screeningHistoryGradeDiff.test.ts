import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cloud", () => ({ supabase: {}, userId: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { diffSnapshots } from "./screeningHistory";
import type { ScreeningSnapshot, SnapshotEntry } from "./screeningSnapshot";

function entry(symbol: string, grade: string, hardFilterPassed: boolean): SnapshotEntry {
  return {
    symbol,
    name: symbol,
    instrumentType: "STOCK",
    sectorCode: "SEC",
    sectorName: "섹터",
    grade,
    status: "",
    totalScore: 80,
    scoreDelta1d: null,
    technicalPoints: 8,
    priorityPoints: 0,
    hardFilterPassed,
  };
}

function snapshot(asOfDate: string, entries: SnapshotEntry[]): ScreeningSnapshot {
  return {
    date: asOfDate,
    savedAt: asOfDate,
    asOfDate,
    marketGateStatus: "RISK_OFF",
    totalCount: entries.length,
    passedCount: entries.filter((e) => e.hardFilterPassed).length,
    gradeACount: entries.filter((e) => e.hardFilterPassed && e.grade === "A").length,
    gradeBCount: entries.filter((e) => e.hardFilterPassed && e.grade === "B").length,
    entries,
  };
}

describe("diffSnapshots grade changes", () => {
  it("counts only passed entries, matching grade A/B counts", () => {
    const previous = snapshot("2026-12-16", [
      entry("000001", "B", true),
      entry("000002", "A", false), // disqualified technical A: not in gradeACount
      entry("000003", "A", true),
      entry("000004", "A", true),
    ]);
    const current = snapshot("2026-12-17", [
      entry("000001", "A", true), // new passed A
      entry("000002", "A", true), // newly passed A (was disqualified)
      entry("000003", "A", false), // disqualified now: excluded
      entry("000004", "B", true), // dropped passed A -> B
      entry("000005", "A", false), // disqualified new technical A: excluded
      entry("000006", "B", false),
    ]);
    const diff = diffSnapshots(current, [previous, current]);
    expect(diff.newGradeA.map((e) => e.symbol)).toEqual(["000001", "000002"]);
    expect(diff.droppedAtoB.map((e) => e.symbol)).toEqual(["000004"]);
  });
});
