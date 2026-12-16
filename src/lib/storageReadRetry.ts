import type { SupabaseClient } from "@supabase/supabase-js";

/** Supabase Storage occasionally answers a plain immutable read with 403 Forbidden,
 * 429/5xx, an opaque `<none>` error, or no response at all. Chart reads are revision-scoped; mutable status reads explicitly
 * bypass the CDN. Repeating a GET does not modify screening inputs or results. A genuinely missing object (404) or an unusable client error is returned
 * immediately so the caller can regenerate the cache instead of stalling the pipeline.
 */
export interface StorageReadErrorLike {
  message?: string | undefined;
  statusCode?: string | number | undefined;
}

export interface StorageReadRetryOptions {
  /** Shared absolute deadline, including waits and reads of other objects. */
  deadlineMs?: number | undefined;
  totalTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Mutable status/signal objects must bypass the CDN. */
  fresh?: boolean | undefined;
  /** Extra attempts after the first one. Default 3. */
  retries?: number | undefined;
  /** Wait before each retry; the last entry repeats if retries outlast the list. */
  delaysMs?: readonly number[] | undefined;
  /** An attempt that never settles is abandoned and retried after this long. Default 20s. */
  timeoutMs?: number | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  onRetry?:
    | ((info: {
        attempt: number;
        maxAttempts: number;
        delayMs: number;
        error: StorageReadErrorLike;
      }) => void)
    | undefined;
}

export type StorageReadOutcome =
  | { status: "ok"; data: Blob; attempts: number }
  | { status: "missing"; attempts: number }
  | { status: "failed"; error: StorageReadErrorLike; attempts: number };

/** One first attempt plus three backoff retries: 500ms, 1000ms, 2000ms. */
export const STORAGE_READ_RETRIES = 3;
export const STORAGE_READ_RETRY_DELAYS_MS = [500, 1000, 2000] as const;
/** Full chart verification keeps retrying longer: CDN 403/5xx can last tens of seconds
 * (2026-12-16 repair attempt 1: two symbols still 403 after 4 attempts).
 * One first attempt plus five retries: 500ms, 1000ms, 2000ms, 4000ms, 8000ms (15.5s total). */
export const STORAGE_VERIFY_READ_RETRIES = 5;
export const STORAGE_VERIFY_READ_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;
/** Hard ceiling so a caller-supplied retry count stays bounded. */
export const STORAGE_READ_MAX_RETRIES = 8;
export const STORAGE_READ_ATTEMPT_TIMEOUT_MS = 20_000;
export const STORAGE_READ_TOTAL_TIMEOUT_MS = 85_000;
export const INTERACTIVE_STORAGE_READ_MS = 8_000;

export function storageReadBudget(ms = INTERACTIVE_STORAGE_READ_MS): StorageReadRetryOptions {
  return { deadlineMs: Date.now() + ms, timeoutMs: Math.min(ms, 2_500) };
}

/** Also bounds auth, mutable pointer reads and uploads made by a request-scoped SDK client. */
export function storageBudgetFetch(
  options: StorageReadRetryOptions,
  fetcher: typeof fetch = fetch,
): typeof fetch {
  return (input, init) => {
    const remaining = (options.deadlineMs ?? Date.now() + INTERACTIVE_STORAGE_READ_MS) - Date.now();
    if (remaining <= 0 || options.signal?.aborted)
      return Promise.reject(new Error("차트 조회 대기시간 한도 초과"));
    const signals = [
      AbortSignal.timeout(remaining),
      ...(init?.signal ? [init.signal] : []),
      ...(options.signal ? [options.signal] : []),
    ];
    return fetcher(input, { ...init, signal: AbortSignal.any(signals) });
  };
}

/** Same rule the cache layer always used: only a real "no such object" means absent. */
export function isStorageObjectMissing(error: StorageReadErrorLike): boolean {
  return String(error.statusCode) === "404" || error.message === "Object not found";
}

// 403 is included on purpose: the Storage CDN intermittently forbids a read of an object
// that exists and is readable milliseconds later (2026-11-24 full-history verification).
const TRANSIENT_STATUSES = new Set([
  "403",
  "408",
  "425",
  "429",
  "500",
  "502",
  "503",
  "504",
  "520",
  "521",
  "522",
  "523",
  "524",
  "529",
]);
const OPAQUE_MESSAGES = new Set(["", "<none>", "none", "undefined", "null", "{}"]);
const TRANSIENT_MESSAGE =
  /forbidden|fetch failed|failed to fetch|network|timeout|timed out|aborted|abort|terminated|socket hang up|econnreset|econnrefused|etimedout|eai_again|enotfound|too many requests|rate limit|service unavailable|internal server error|bad gateway|gateway timeout|upstream|cloudflare|connection |temporar/i;

/** True when the same read is worth repeating; false for defects that will not heal. */
export function isTransientStorageReadError(error: StorageReadErrorLike): boolean {
  if (isStorageObjectMissing(error)) return false;
  const status = String(error.statusCode ?? "").trim();
  if (TRANSIENT_STATUSES.has(status)) return true;
  // Remaining 4xx answers (400, 401, 410, …) describe the request itself, not the moment.
  if (/^4\d\d$/.test(status)) return false;
  const message = (error.message ?? "").trim();
  // Supabase reports a failed or unreadable response as a bare "<none>" with no status.
  if (OPAQUE_MESSAGES.has(message.toLowerCase())) return true;
  return TRANSIENT_MESSAGE.test(message);
}

function asStorageError(thrown: unknown): StorageReadErrorLike {
  if (thrown && typeof thrown === "object") {
    const candidate = thrown as StorageReadErrorLike;
    return {
      message: typeof candidate.message === "string" ? candidate.message : String(thrown),
      statusCode: candidate.statusCode,
    };
  }
  return { message: thrown === undefined ? "<none>" : String(thrown) };
}

/** One read attempt, abandoned (and therefore retried) when it never settles. */
async function downloadOnce(
  client: SupabaseClient,
  bucket: string,
  path: string,
  timeoutMs: number,
  options: StorageReadRetryOptions,
): Promise<{ data: Blob | null; error: StorageReadErrorLike | null }> {
  const controller = new AbortController();
  let cancel!: () => void;
  const cancelled = new Promise<{ kind: "thrown"; error: StorageReadErrorLike }>((resolve) => {
    cancel = () => {
      controller.abort();
      resolve({
        kind: "thrown",
        error: { statusCode: "408", message: "차트 조회가 취소됐습니다." },
      });
    };
  });
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  // The rejection handler is attached immediately so a late failure after the timeout
  // never surfaces as an unhandled rejection once the attempt has been abandoned.
  const request = Promise.resolve()
    .then(() =>
      client.storage
        .from(bucket)
        .download(path, options.fresh ? { cacheNonce: crypto.randomUUID() } : undefined, {
          signal: controller.signal,
          ...(options.fresh ? { cache: "no-store" } : {}),
        }),
    )
    .then(
      (result) => ({ kind: "result" as const, result }),
      (thrown: unknown) => ({ kind: "thrown" as const, error: asStorageError(thrown) }),
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ kind: "thrown"; error: StorageReadErrorLike }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        kind: "thrown",
        error: { statusCode: "408", message: `차트 캐시 읽기 시간 초과 (${timeoutMs}ms)` },
      });
    }, timeoutMs);
  });
  try {
    const settled = await Promise.race([request, timeout, cancelled]);
    if (settled.kind === "thrown") return { data: null, error: settled.error };
    const { data, error } = settled.result;
    if (error) return { data: null, error: asStorageError(error) };
    // A null body without an error is the same opaque failure: retry it, never cache it.
    if (!data) return { data: null, error: { message: "<none>" } };
    return { data, error: null };
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
  }
}

async function retrySleep(ms: number, signal?: AbortSignal) {
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
  });
}

/** Read one storage object, retrying only failures that can heal on their own. */
export async function downloadStorageObject(
  client: SupabaseClient,
  bucket: string,
  path: string,
  options: StorageReadRetryOptions = {},
): Promise<StorageReadOutcome> {
  const retries = Math.min(
    STORAGE_READ_MAX_RETRIES,
    Math.max(0, Math.floor(options.retries ?? STORAGE_READ_RETRIES)),
  );
  const delays = options.delaysMs ?? STORAGE_READ_RETRY_DELAYS_MS;
  const maxAttempts = retries + 1;
  const timeoutMs = options.timeoutMs ?? STORAGE_READ_ATTEMPT_TIMEOUT_MS;
  const deadline = Math.min(
    options.deadlineMs ?? Infinity,
    Date.now() + (options.totalTimeoutMs ?? STORAGE_READ_TOTAL_TIMEOUT_MS),
  );
  let attempts = 0;
  for (;;) {
    const remaining = deadline - Date.now();
    if (options.signal?.aborted || remaining <= 0)
      return {
        status: "failed",
        attempts,
        error: {
          statusCode: "408",
          message: "차트 조회 대기시간 한도를 초과했거나 조회가 취소됐습니다.",
        },
      };
    attempts += 1;
    const { data, error } = await downloadOnce(
      client,
      bucket,
      path,
      Math.min(timeoutMs, remaining),
      options,
    );
    if (!error && data) return { status: "ok", data, attempts };
    const failure = error ?? { message: "<none>" };
    if (isStorageObjectMissing(failure)) return { status: "missing", attempts };
    const retriesUsed = attempts - 1;
    if (options.signal?.aborted || !isTransientStorageReadError(failure) || retriesUsed >= retries)
      return { status: "failed", error: failure, attempts };
    const delayMs = delays.length ? (delays[Math.min(retriesUsed, delays.length - 1)] ?? 0) : 0;
    if (Date.now() + delayMs >= deadline) return { status: "failed", error: failure, attempts };
    options.onRetry?.({ attempt: attempts, maxAttempts, delayMs, error: failure });
    if (delayMs > 0)
      await (options.sleep ? options.sleep(delayMs) : retrySleep(delayMs, options.signal));
  }
}
