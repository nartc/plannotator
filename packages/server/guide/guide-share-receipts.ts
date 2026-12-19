/**
 * Local per-share receipt store (`<dataDir>/guide-shares/<id>.json`, dir `0700`,
 * file `0600`) for CLI-created Guided Review share links that have no saved-guide
 * envelope of their own (`--inbox-message`, `--guide`, `--snapshot`).
 *
 * Independent per-share files eliminate cross-process lost-update races by
 * construction: concurrent uploads generate distinct 22-char base64url IDs and
 * write to independent files with no shared lock or read-modify-write cycle.
 *
 * Durability guarantees:
 * - Each receipt file carries `{ version: 1, share: GuideShareReceipt }`.
 * - Strict reads distinguish `ENOENT` from unreadable, corrupt, or unsupported
 *   future-version files and throw instead of silently overwriting credentials.
 * - Writes use an exclusive `0600` temp file (`flag: "wx"`), full-buffer write
 *   loop (`writeAllSync`), `fsyncSync`, close, and atomic `renameSync`, cleaning
 *   up the temp file on any failure.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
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

interface SingleReceiptFile {
  version: 1;
  share: GuideShareReceipt;
}

const RECEIPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function getGuideShareReceiptsDir(): string {
  return join(getPlannotatorDataDir(), "guide-shares");
}

export function getGuideShareReceiptPath(id: string): string {
  if (!RECEIPT_ID_PATTERN.test(id)) {
    throw new Error(`Invalid share receipt id: ${JSON.stringify(id)}`);
  }
  return join(getGuideShareReceiptsDir(), `${id}.json`);
}

function isValidReceipt(value: unknown): value is GuideShareReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    RECEIPT_ID_PATTERN.test(r.id) &&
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

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw new Error(`Short write: wrote ${offset} of ${data.byteLength} bytes`);
    }
    offset += written;
  }
}

function readSingleReceiptFile(path: string, expectedId?: string): GuideShareReceipt | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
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
  const obj = parsed as Partial<SingleReceiptFile>;
  if (obj.version !== 1) {
    throw new Error(`Receipt file ${path} has unsupported version ${JSON.stringify(obj.version)}.`);
  }
  if (!isValidReceipt(obj.share)) {
    throw new Error(`Receipt file ${path} contains an invalid share receipt.`);
  }
  if (expectedId !== undefined && obj.share.id !== expectedId) {
    throw new Error(`Receipt file ${path} id mismatch (expected ${expectedId}, got ${obj.share.id}).`);
  }
  return obj.share;
}

export function readGuideShareReceiptsStrict(): GuideShareReceipt[] {
  const dir = getGuideShareReceiptsDir();
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new Error(`Could not list ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const out: GuideShareReceipt[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!RECEIPT_ID_PATTERN.test(id)) continue;
    const receipt = readSingleReceiptFile(join(dir, name), id);
    if (receipt) out.push(receipt);
  }
  return out;
}

export function readGuideShareReceipts(): GuideShareReceipt[] {
  return readGuideShareReceiptsStrict();
}

export function findGuideShareReceipt(id: string): GuideShareReceipt | null {
  if (!RECEIPT_ID_PATTERN.test(id)) return null;
  return readSingleReceiptFile(getGuideShareReceiptPath(id), id);
}

export function recordGuideShareReceipt(receipt: GuideShareReceipt): void {
  if (!isValidReceipt(receipt)) {
    throw new Error(`Invalid share receipt for id ${JSON.stringify((receipt as { id?: unknown })?.id)}`);
  }
  const dir = getGuideShareReceiptsDir();
  const path = getGuideShareReceiptPath(receipt.id);
  // Refuse to silently overwrite an existing unreadable/corrupt/future-version receipt for this ID.
  readSingleReceiptFile(path, receipt.id);

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload: SingleReceiptFile = { version: 1, share: receipt };
  const buf = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf-8");
  const tmp = join(dir, `.${receipt.id}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeAllSync(fd, buf);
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

export function removeGuideShareReceipt(id: string): boolean {
  if (!RECEIPT_ID_PATTERN.test(id)) return false;
  const path = getGuideShareReceiptPath(id);
  const existing = readSingleReceiptFile(path, id);
  if (!existing) return false;
  try {
    unlinkSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}
