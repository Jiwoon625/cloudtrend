import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, expect, test, vi } from "vitest";
import {
  downloadStorageObject,
  storageReadBudget,
  storageBudgetFetch,
} from "../src/lib/storageReadRetry";

afterEach(() => vi.restoreAllMocks());

test("real SDK retries HTTP 429 and keeps the object and authorization unchanged", async () => {
  const requests: Array<{ path: string; auth: string | undefined }> = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url!, auth: req.headers.authorization });
    if (requests.length === 1) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ statusCode: "429", message: "Too Many Requests" }));
    } else res.end("same bytes");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = createClient(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      "synthetic-key",
      { auth: { persistSession: false } },
    );
    const outcome = await downloadStorageObject(client, "bucket", "owner/revision/object", {
      delaysMs: [0],
    });
    expect(outcome).toMatchObject({ status: "ok", attempts: 2 });
    if (outcome.status === "ok") expect(await outcome.data.text()).toBe("same bytes");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("real SDK aborts stalled response bodies and releases sockets in a bounded batch", async () => {
  let opened = 0,
    closed = 0;
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.write("partial body");
  });
  server.on("connection", (socket) => {
    opened++;
    socket.on("close", () => closed++);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = createClient(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      "synthetic-key",
      { auth: { persistSession: false } },
    );
    const started = Date.now();
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        downloadStorageObject(client, "bucket", `owner/${i}`, {
          timeoutMs: 30,
          totalTimeoutMs: 100,
          delaysMs: [2],
        }),
      ),
    );
    expect(outcomes.every((x) => x.status === "failed" && x.attempts <= 4)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(opened).toBeGreaterThan(0);
    // Undici can retain idle sockets, but every started response must be cancelled.
    expect(closed).toBeGreaterThanOrEqual(8);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a shared deadline includes earlier objects and never starts an expired read", async () => {
  const download = vi.fn(async () => ({ data: new Blob(["ok"]), error: null }));
  const client = { storage: { from: () => ({ download }) } } as unknown as SupabaseClient;
  const budget = storageReadBudget(10);
  expect((await downloadStorageObject(client, "b", "first", budget)).status).toBe("ok");
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(await downloadStorageObject(client, "b", "second", budget)).toMatchObject({
    status: "failed",
    attempts: 0,
  });
  expect(download).toHaveBeenCalledTimes(1);
});

test("external cancellation stops retries and aborts the in-flight SDK request", async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const download = vi.fn((_path, _options, parameters) => {
    requestSignal = parameters.signal;
    return new Promise(() => {});
  });
  const client = { storage: { from: () => ({ download }) } } as unknown as SupabaseClient;
  const result = downloadStorageObject(client, "b", "path", { signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  expect(await result).toMatchObject({ status: "failed", attempts: 1 });
  expect(requestSignal?.aborted).toBe(true);
  expect(download).toHaveBeenCalledTimes(1);
});

test("request-scoped fetch bounds auth and pointer reads as well as chart downloads", async () => {
  const fetcher = ((_input: unknown, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
    })) as typeof fetch;
  await expect(
    storageBudgetFetch(storageReadBudget(5), fetcher)("https://example.test/auth"),
  ).rejects.toThrow("aborted");
});
