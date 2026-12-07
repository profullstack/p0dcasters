import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, rm, stat, statfs, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

/**
 * Where recordings live. Two drivers behind one small interface:
 *
 * - **r2**: Cloudflare R2 over its S3 API, through Bun's built-in S3 client
 *   (no SDK). Private bucket; downloads are short-lived presigned URLs. On as
 *   soon as R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY
 *   are set (the house storage rule: Railway volume or R2, private).
 * - **disk**: a directory (STUDIO_STORAGE_DIR, default /data/studio, a docker
 *   volume on the host). Used until R2 is configured. Because the host disk is
 *   shared with the whole fleet it is capped twice: STUDIO_DISK_CAP_GB in total
 *   (default 10) and a free-space floor (STUDIO_DISK_FLOOR_GB, default 40)
 *   under which new parts are refused with 507 instead of filling the disk.
 *
 * Keys are `<session>/<track>/parts/<seq>` while recording and
 * `<session>/<track>.<ext>` once assembled.
 */

function env(key: string): string | undefined {
  return process.env[key];
}

export type Driver = "r2" | "disk";

type BunS3File = {
  write(data: Uint8Array | string | Blob | Response, opts?: { type?: string }): Promise<number>;
  arrayBuffer(): Promise<ArrayBuffer>;
  exists(): Promise<boolean>;
  delete(): Promise<void>;
  writer(opts?: { partSize?: number; type?: string; retry?: number; queueSize?: number }): {
    write(chunk: Uint8Array): number | Promise<number>;
    end(): Promise<number>;
  };
  presign(opts: { expiresIn: number; method?: string; type?: string }): string;
};
type BunS3Client = {
  file(key: string): BunS3File;
  list(opts: { prefix?: string; maxKeys?: number; startAfter?: string }): Promise<{ contents?: { key: string }[]; isTruncated?: boolean }>;
};

export function driver(): Driver {
  return env("R2_ACCOUNT_ID") && env("R2_BUCKET") && env("R2_ACCESS_KEY_ID") && env("R2_SECRET_ACCESS_KEY") ? "r2" : "disk";
}

let s3: BunS3Client | null = null;
function r2(): BunS3Client {
  if (s3) return s3;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Bun = (globalThis as any).Bun;
  if (!Bun?.S3Client) throw new Error("R2 storage needs the Bun runtime (Bun.S3Client)");
  s3 = new Bun.S3Client({
    accessKeyId: env("R2_ACCESS_KEY_ID"),
    secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
    endpoint: env("R2_ENDPOINT") || `https://${env("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    bucket: env("R2_BUCKET"),
  }) as BunS3Client;
  return s3;
}

export function rootDir(): string {
  return env("STUDIO_STORAGE_DIR") || "/data/studio";
}

/** Keys are built from server-made ids only, but never let one climb out of the root. */
function diskPath(key: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(key) || key.includes("..")) throw new Error(`bad storage key ${key}`);
  return path.join(rootDir(), key);
}

export function partKey(sessionId: string, trackId: string, seq: number): string {
  return `${sessionId}/${trackId}/parts/${String(seq).padStart(6, "0")}`;
}

export function finalKey(sessionId: string, trackId: string, ext: string): string {
  return `${sessionId}/${trackId}.${ext}`;
}

export async function putPart(key: string, data: Uint8Array): Promise<void> {
  if (driver() === "r2") {
    await r2().file(key).write(data, { type: "application/octet-stream" });
    return;
  }
  const p = diskPath(key);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, data);
}

async function getPart(key: string): Promise<Uint8Array> {
  if (driver() === "r2") return new Uint8Array(await r2().file(key).arrayBuffer());
  return new Uint8Array(await readFile(diskPath(key)));
}

/**
 * Concatenate parts 0..count-1 into the final object. MediaRecorder's chunks
 * from one recorder are one continuous WebM/MP4 stream, so byte concatenation
 * is the file. Missing parts are skipped (a crashed tab), never fatal.
 */
export async function assemble(keys: string[], dest: string, type: string): Promise<number> {
  let total = 0;
  if (driver() === "r2") {
    const w = r2().file(dest).writer({ partSize: 8 * 1024 * 1024, type, retry: 3, queueSize: 2 });
    for (const k of keys) {
      let buf: Uint8Array;
      try {
        buf = await getPart(k);
      } catch {
        continue;
      }
      await w.write(buf);
      total += buf.byteLength;
    }
    await w.end();
    return total;
  }
  const out = diskPath(dest);
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, new Uint8Array(0));
  for (const k of keys) {
    let buf: Uint8Array;
    try {
      buf = await getPart(k);
    } catch {
      continue;
    }
    await appendFile(out, buf);
    total += buf.byteLength;
  }
  return total;
}

/** Delete everything under a prefix (a session, or one track's parts). */
export async function removePrefix(prefix: string): Promise<void> {
  if (driver() === "r2") {
    const c = r2();
    for (let guard = 0; guard < 1000; guard++) {
      const page = await c.list({ prefix, maxKeys: 1000 });
      const keys = (page.contents ?? []).map((o) => o.key);
      if (!keys.length) return;
      for (const k of keys) await c.file(k).delete().catch(() => {});
      if (!page.isTruncated) return;
    }
    return;
  }
  await rm(diskPath(prefix.replace(/\/$/, "")), { recursive: true, force: true });
}

export async function removeKey(key: string): Promise<void> {
  if (driver() === "r2") {
    await r2().file(key).delete().catch(() => {});
    return;
  }
  await rm(diskPath(key), { force: true });
}

/** A download for the final object: a presigned URL (r2) or a stream (disk). */
export async function download(
  key: string,
  opts: { filename: string; type: string; range?: string | null },
): Promise<Response> {
  if (driver() === "r2") {
    const url = r2().file(key).presign({ expiresIn: 600, method: "GET" });
    return new Response(null, { status: 302, headers: { location: url, "cache-control": "private, no-store" } });
  }
  const p = diskPath(key);
  let size: number;
  try {
    size = (await stat(p)).size;
  } catch {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const headers: Record<string, string> = {
    "content-type": opts.type,
    "accept-ranges": "bytes",
    "content-disposition": `attachment; filename="${opts.filename.replace(/[^A-Za-z0-9._ -]/g, "_")}"`,
    "cache-control": "private, no-store",
  };
  const m = opts.range ? /^bytes=(\d*)-(\d*)$/.exec(opts.range.trim()) : null;
  if (m && size > 0) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    if (!m[1]) end = size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    const body = Readable.toWeb(createReadStream(p, { start, end })) as ReadableStream;
    return new Response(body, {
      status: 206,
      headers: { ...headers, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}` },
    });
  }
  const body = Readable.toWeb(createReadStream(p)) as ReadableStream;
  return new Response(body, { status: 200, headers: { ...headers, "content-length": String(size) } });
}

/**
 * Whether a new part of `bytes` may be written. Always yes on R2; on disk,
 * no once the studio holds STUDIO_DISK_CAP_GB or the volume's free space
 * would drop under STUDIO_DISK_FLOOR_GB.
 */
export async function hasRoom(bytes: number, usedBytes: () => Promise<number>): Promise<boolean> {
  if (driver() === "r2") return true;
  const gb = 1024 ** 3;
  const cap = Number(env("STUDIO_DISK_CAP_GB") || 10) * gb;
  const floor = Number(env("STUDIO_DISK_FLOOR_GB") || 40) * gb;
  if ((await usedBytes()) + bytes > cap) return false;
  try {
    await mkdir(rootDir(), { recursive: true });
    const s = await statfs(rootDir());
    if (Number(s.bavail) * Number(s.bsize) - bytes < floor) return false;
  } catch {
    /* statfs unsupported: the total cap still holds */
  }
  return true;
}

/** Disk only: session directories present, for the sweep's orphan check. */
export async function listSessionDirs(): Promise<string[]> {
  if (driver() === "r2") return [];
  try {
    return (await readdir(rootDir(), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}
