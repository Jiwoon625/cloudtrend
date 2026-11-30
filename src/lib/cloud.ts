import { downloadStorageObject, type StorageReadRetryOptions } from "./storageReadRetry";
import { createClient } from "@supabase/supabase-js";
import { downloadFreshObject } from "./freshStorage";
import { isMutableViewObject } from "./mutableViewObject";
import { isCompressedCacheObject } from "./cacheObjectEncoding";
import { readFreshCacheObject, writeFreshCacheObject } from "./cacheObjectStorage";

// Publishable credentials only. Authorization is enforced by Supabase RLS.
export const supabase = createClient(
  import.meta.env["VITE_SUPABASE_URL"] || "https://ahbvrtugugwnbrfnbxzp.supabase.co",
  import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"] ||
    "sb_publishable_j1o5NMjbXz7UA1CsbCj1dA_hiMBgBlE",
);
export async function userId() {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  if (!data.session) throw new Error("먼저 로그인해 주세요.");
  return data.session.user.id;
}
export type DatasetKind = "kr" | "us" | "backtest";
export interface CloudFile<M> {
  text: string;
  meta: M;
}
export const CLOUD_DATA_BUCKET = "cloudtrend-data";
const BUCKET = CLOUD_DATA_BUCKET;
/** 파일 1개 크기 상한(무료 플랜의 파일당 50MB 제한 보호). 전체 개수는 제한하지 않는다. */
export const MAX_FILE_BYTES = 45 * 1024 * 1024;

function isMissing(error: { statusCode?: string; message: string }) {
  return String(error.statusCode) === "404" || error.message === "Object not found";
}

/** 로그인한 계정 폴더 기준 경로를 만든다. */
export async function ownerPath(relative: string) {
  return `${await userId()}/${relative}`;
}

export async function readObject<T>(path: string): Promise<T | null> {
  // Screening/dashboard pointers are gzip-encoded in storage (see cacheObjectEncoding).
  if (isCompressedCacheObject(path)) {
    try {
      return await readFreshCacheObject<T>(supabase, BUCKET, path);
    } catch (error) {
      throw new Error(
        `클라우드 파일을 불러오지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const { data, error } = await (isMutableViewObject(path)
    ? downloadFreshObject(supabase, BUCKET, path)
    : supabase.storage.from(BUCKET).download(path));
  if (error) {
    if (isMissing(error as { statusCode?: string; message: string })) return null;
    throw new Error(`클라우드 파일을 불러오지 못했습니다: ${error.message}`);
  }
  return JSON.parse(await data.text()) as T;
}

export async function writeObject(path: string, value: unknown) {
  if (isCompressedCacheObject(path)) {
    await writeFreshCacheObject(supabase, BUCKET, path, value);
    return;
  }
  const body = new Blob([JSON.stringify(value)], { type: "application/json" });
  if (body.size > MAX_FILE_BYTES)
    throw new Error("파일 1개 크기는 45MB 이하여야 합니다. 파일을 나눠 여러 개로 올려 주세요.");
  const { error } = await supabase.storage.from(BUCKET).upload(path, body, {
    upsert: true,
    contentType: "application/json",
    ...(isMutableViewObject(path) ? { cacheControl: "0" } : {}),
  });
  if (error) throw new Error(`클라우드 저장 실패: ${error.message}`);
}

export async function readTextObject(path: string): Promise<string | null> {
  const { data, error } = await supabase.storage.from(BUCKET).download(path);
  if (error) {
    if (isMissing(error as { statusCode?: string; message: string })) return null;
    throw new Error(`클라우드 텍스트를 불러오지 못했습니다: ${error.message}`);
  }
  return data.text();
}

export async function writeTextObject(path: string, text: string, contentType = "text/csv") {
  const body = new Blob([text], { type: contentType });
  if (body.size > MAX_FILE_BYTES)
    throw new Error("파일 1개 크기는 45MB 이하여야 합니다. 파일을 나눠 여러 개로 올려 주세요.");
  const { error } = await supabase.storage.from(BUCKET).upload(path, body, {
    upsert: true,
    contentType,
    ...(isMutableViewObject(path) ? { cacheControl: "0" } : {}),
  });
  if (error) throw new Error(`클라우드 저장 실패: ${error.message}`);
  return body.size;
}

export async function readBinaryObject(
  path: string,
  options?: StorageReadRetryOptions,
): Promise<Uint8Array | null> {
  if (options) {
    const result = await downloadStorageObject(supabase, BUCKET, path, {
      ...options,
      fresh: isMutableViewObject(path),
    });
    if (result.status === "missing") return null;
    if (result.status === "failed") throw new Error(`차트 조회 실패: ${result.error.message}`);
    return new Uint8Array(await result.data.arrayBuffer());
  }
  const { data, error } = await (isMutableViewObject(path)
    ? downloadFreshObject(supabase, BUCKET, path)
    : supabase.storage.from(BUCKET).download(path));
  if (error) {
    if (isMissing(error as { statusCode?: string; message: string })) return null;
    throw new Error(`클라우드 바이너리를 불러오지 못했습니다: ${error.message}`);
  }
  return new Uint8Array(await data.arrayBuffer());
}

export async function writeBinaryObject(
  path: string,
  bytes: Uint8Array,
  contentType = "application/octet-stream",
) {
  if (bytes.byteLength > MAX_FILE_BYTES)
    throw new Error("파일 1개 크기는 45MB 이하여야 합니다. 파일을 나눠 여러 개로 올려 주세요.");
  const body = new Blob([bytes as BlobPart], { type: contentType });
  const { error } = await supabase.storage.from(BUCKET).upload(path, body, {
    upsert: true,
    contentType,
    ...(isMutableViewObject(path) ? { cacheControl: "0" } : {}),
  });
  if (error) throw new Error(`클라우드 저장 실패: ${error.message}`);
  return bytes.byteLength;
}

export async function removeObjects(paths: string[]) {
  if (paths.length === 0) return;
  const { error } = await supabase.storage.from(BUCKET).remove(paths);
  if (error) throw error;
}

export async function readFile<M>(kind: DatasetKind): Promise<CloudFile<M> | null> {
  return readObject<CloudFile<M>>(await ownerPath(`${kind}.json`));
}
export async function writeFile<M>(kind: DatasetKind, value: CloudFile<M>) {
  await writeObject(await ownerPath(`${kind}.json`), value);
}
export async function removeFile(kind: DatasetKind) {
  await removeObjects([await ownerPath(`${kind}.json`)]);
}
