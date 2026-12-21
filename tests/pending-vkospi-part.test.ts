import { describe, expect, it } from "vitest";
import type { CanonicalSourceRow } from "../src/lib/sourceData";
import { isPendingVkospiPart } from "../scripts/pending-vkospi-part";
import { pendingVkospiFixture, vkospiRow } from "./pending-vkospi-fixture";

const previous = "2026-12-18";
const latest = "2026-12-21";
const manifest = {
  krxPublicationEvidence: { calendar: { latestSession: latest, previousSession: previous } },
  vkospiEvidence: { status: "PENDING_PUBLICATION", latestDate: previous, rows: 2 },
};
const rows = [vkospiRow("2026-12-17"), vkospiRow(previous)];

describe("isPendingVkospiPart", () => {
  it("accepts a VKOSPI index part whose rows stop at the evidence previous session", () => {
    expect(isPendingVkospiPart({ rows, manifest, maxDate: previous })).toBe(true);
    const fixture = pendingVkospiFixture();
    expect(
      isPendingVkospiPart({
        rows: fixture.rows,
        manifest: fixture.manifest,
        maxDate: fixture.source.max_date,
      }),
    ).toBe(true);
  });

  it.each<[string, CanonicalSourceRow[]]>([
    ["a non-VKOSPI symbol", [vkospiRow("2026-12-17"), vkospiRow(previous, { symbol: "KOSPI" })]],
    ["a non-INDEX type", [vkospiRow("2026-12-17"), vkospiRow(previous, { type: "STOCK" })]],
    ["empty rows", []],
  ])("rejects %s", (_name, partRows) => {
    expect(isPendingVkospiPart({ rows: partRows, manifest, maxDate: previous })).toBe(false);
  });

  it("rejects a missing max date or a part that does not end at the evidence previous session", () => {
    expect(isPendingVkospiPart({ rows, manifest, maxDate: null })).toBe(false);
    expect(isPendingVkospiPart({ rows, manifest, maxDate: "2026-12-17" })).toBe(false);
    expect(isPendingVkospiPart({ rows, manifest, maxDate: latest })).toBe(false);
  });

  it.each<[string, unknown]>([
    ["absent evidence", { ...manifest, vkospiEvidence: undefined }],
    [
      "unavailable evidence",
      { ...manifest, vkospiEvidence: { ...manifest.vkospiEvidence, status: "UNAVAILABLE" } },
    ],
    [
      "exact evidence",
      { ...manifest, vkospiEvidence: { ...manifest.vkospiEvidence, status: "EXACT_READY" } },
    ],
    [
      "a different latest date",
      { ...manifest, vkospiEvidence: { ...manifest.vkospiEvidence, latestDate: "2026-12-17" } },
    ],
    [
      "a different row count",
      { ...manifest, vkospiEvidence: { ...manifest.vkospiEvidence, rows: 3 } },
    ],
    [
      "a non-integer row count",
      { ...manifest, vkospiEvidence: { ...manifest.vkospiEvidence, rows: 2.5 } },
    ],
    [
      "a different previous session",
      {
        ...manifest,
        krxPublicationEvidence: {
          calendar: { latestSession: latest, previousSession: "2026-12-17" },
        },
      },
    ],
    [
      "a missing previous session",
      { ...manifest, krxPublicationEvidence: { calendar: { latestSession: latest } } },
    ],
    ["a null evidence object", { ...manifest, vkospiEvidence: null }],
    ["a missing evidence object", { krxPublicationEvidence: manifest.krxPublicationEvidence }],
  ])("rejects %s", (_name, changed) => {
    expect(isPendingVkospiPart({ rows, manifest: changed, maxDate: previous })).toBe(false);
  });

  it("rejects a non-object manifest", () => {
    for (const value of [null, undefined, "manifest", 1, []])
      expect(isPendingVkospiPart({ rows, manifest: value, maxDate: previous })).toBe(false);
  });
});
