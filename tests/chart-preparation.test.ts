import { gzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { expect, test } from "vitest";
import {
  readChartPreparationStatus,
  writeChartPreparationStatus,
} from "../src/lib/chartPreparation.server";
import { chartPreparationPath } from "../src/lib/chartPreparation";
import { chartReadyPath } from "../src/lib/instrumentChartContract";

const identity = { inputFingerprint: "a".repeat(64), resultDigest: "b".repeat(64) };
function fixture() {
  const files = new Map<string, Uint8Array>();
  const client = {
    storage: {
      from: () => ({
        upload: async (key: string, bytes: Uint8Array) => {
          files.set(key, bytes);
          return { error: null };
        },
        download: async (key: string) =>
          files.has(key)
            ? { data: new Blob([files.get(key)! as BlobPart]), error: null }
            : { data: null, error: { statusCode: "404", message: "Object not found" } },
      }),
    },
  } as unknown as SupabaseClient;
  const markers = () => {
    for (const kind of ["scored", "etf"] as const) {
      files.set(
        `owner/${chartReadyPath(identity, kind)}`,
        gzipSync(JSON.stringify({ ready: { buckets: 1 } })),
      );
      files.set(
        `owner/${chartReadyPath(identity, kind).replace("-ready", "-all-ready")}`,
        gzipSync(
          JSON.stringify({ ready: { symbols: kind === "etf" ? 2 : 3, readbackVerified: true } }),
        ),
      );
    }
  };
  return { files, client, markers };
}
test("old deployments need all readiness markers with exact verified universe counts", async () => {
  const f = fixture();
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("PREPARING");
  f.markers();
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("COMPLETED_VERIFIED");
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 4, etfs: 2 })).status,
  ).toBe("PREPARING");
});
test.each(["PREPARING", "INCOMPLETE"] as const)(
  "%s overrides stale completion markers",
  async (status) => {
    const f = fixture();
    f.markers();
    await writeChartPreparationStatus(f.client, "owner", {
      ...identity,
      version: "chart-preparation-v1",
      status,
      recent: false,
      full: false,
    });
    expect(
      (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 }))
        .status,
    ).toBe(status);
  },
);
test("cross-owner, cross-revision, corrupt and unreadable status cannot claim completion", async () => {
  const f = fixture();
  f.markers();
  expect(
    (await readChartPreparationStatus(f.client, "other", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("PREPARING");
  const key = `owner/${chartPreparationPath(identity)}`;
  f.files.set(key, new TextEncoder().encode("corrupt"));
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("UNKNOWN");
  f.files.set(
    key,
    gzipSync(
      JSON.stringify({
        status: {
          ...identity,
          version: "chart-preparation-v1",
          resultDigest: "c".repeat(64),
          status: "COMPLETED_VERIFIED",
        },
      }),
    ),
  );
  expect(
    (await readChartPreparationStatus(f.client, "owner", identity, { stocks: 3, etfs: 2 })).status,
  ).toBe("UNKNOWN");
  expect(
    (
      await readChartPreparationStatus(
        f.client,
        "owner",
        identity,
        { stocks: 3, etfs: 2 },
        { deadlineMs: 0 },
      )
    ).status,
  ).toBe("UNKNOWN");
});
