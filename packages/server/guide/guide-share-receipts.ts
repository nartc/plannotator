/**
 * Local receipt store (`<dataDir>/guide-shares.json`, mode `0600`) for
 * CLI-created Guided Review share links that have no saved-guide envelope of
 * their own (`--inbox-message`, `--guide`, `--snapshot`). Allows
 * `plannotator guide unshare` to target the exact originating `serviceUrl`
 * (and recover the delete token) without relying on current config.
 *
 * Uses a cross-process lockfile (`guide-shares.json.lock`) around read-modify-write,
 * refuses to silently overwrite corrupted/unreadable receipt files, and writes
 * atomically via an exclusive `0600` temp file + fsync + rename.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { getPlannotatorDataDir } from "@plannotator/shared/data-dir";

export interface GuideShareReceipt {
  readonly id: string;
  readonly url: string;
  readonly serviceUrl: string;
  readonly deleteToken: string;
  readonly messageId?: string;
  readonly strict?: boolean;
  readonly createdAt: string;
}

interface ReceiptFile {
  version: 1;
  shares: GuideShareReceipt[];
}

const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 3_000;

export function getGuideShareReceiptsPath(): string {
  return join(getPlannotatorDataDir(), "guide-shares.json");
}

function isValidReceipt(value: unknown): value is GuideShareReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    r.id.length > 0 &&
    typeof r.url === "string" &&
    r.url.length > 0 &&
    typeof r.serviceUrl === "string" &&
    r.serviceUrl.length > 0 &&
    typeof r.deleteToken === "string" &&
    r.deleteToken.length > 0 &&
    typeof r.createdAt === "string" &&
    (r.messageId === undefined || typeof r.messageId === "string") &&
    (r.strict === undefined || typeof r.strict === "boolean")
  );
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withReceiptsLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw new Error(`Could not lock ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try {
            unlinkSync(lockPath);
          } catch {
            // another contender removed it
          }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock on ${path}`);
      }
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Read receipts strictly: `ENOENT` returns `[]`; any read error or malformed
 * file throws so callers never silently overwrite existing delete tokens.
 */
export function readGuideShareReceiptsStrict(): GuideShareReceipt[] {
  const path = getGuideShareReceiptsPath();
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new Error(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Receipt file ${path} is not valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Receipt file ${path} must be a JSON object.`);
  }
  const obj = parsed as Partial<ReceiptFile>;
  if (!Array.isArray(obj.shares) || !obj.shares.every(isValidReceipt)) {
    throw new Error(`Receipt file ${path} contains invalid share receipt entries.`);
  }
  return [...obj.shares];
}

export function readGuideShareReceipts(): GuideShareReceipt[] {
  return readGuideShareReceiptsStrict();
}

function writeGuideShareReceiptsAtomic(path: string, shares: readonly GuideShareReceipt[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const payload: ReceiptFile = { version: 1, shares: [...shares] };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeSync(fd, serialized, undefined, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function findGuideShareReceipt(id: string): GuideShareReceipt | null {
  return readGuideShareReceiptsStrict().find((r) => r.id === id) ?? null;
}

export function recordGuideShareReceipt(receipt: GuideShareReceipt): void {
  const path = getGuideShareReceiptsPath();
  withReceiptsLock(path, () => {
    const existing = readGuideShareReceiptsStrict().filter((r) => r.id !== receipt.id);
    existing.push(receipt);
    writeGuideShareReceiptsAtomic(path, existing);
  });
}

export function removeGuideShareReceipt(id: string): boolean {
  const path = getGuideShareReceiptsPath();
  return withReceiptsLock(path, () => {
    const existing = readGuideShareReceiptsStrict();
    const next = existing.filter((r) => r.id !== id);
    if (next.length === existing.length) return false;
    writeGuideShareReceiptsAtomic(path, next);
    return true;
  });
}
