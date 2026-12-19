/**
 * Local receipt store (`<dataDir>/guide-shares.json`, mode `0600`) for
 * CLI-created Guided Review share links (e.g. `plannotator guide share --inbox-message`)
 * that have no saved-guide envelope of their own. Allows `plannotator guide unshare`
 * to target the exact originating `serviceUrl` without relying on current config.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getPlannotatorDataDir } from "@plannotator/shared/data-dir";

export interface GuideShareReceipt {
  readonly id: string;
  readonly url: string;
  readonly serviceUrl: string;
  readonly deleteToken: string;
  readonly messageId?: string;
  readonly createdAt: string;
}

interface ReceiptFile {
  version: 1;
  shares: GuideShareReceipt[];
}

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
    (r.messageId === undefined || typeof r.messageId === "string")
  );
}

export function readGuideShareReceipts(): GuideShareReceipt[] {
  const path = getGuideShareReceiptsPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<ReceiptFile>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.shares)) return [];
    return parsed.shares.filter(isValidReceipt);
  } catch {
    return [];
  }
}

function writeGuideShareReceipts(shares: readonly GuideShareReceipt[]): void {
  const path = getGuideShareReceiptsPath();
  mkdirSync(dirname(path), { recursive: true });
  const payload: ReceiptFile = { version: 1, shares: [...shares] };
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  renameSync(tmp, path);
}

export function findGuideShareReceipt(id: string): GuideShareReceipt | null {
  return readGuideShareReceipts().find((r) => r.id === id) ?? null;
}

export function recordGuideShareReceipt(receipt: GuideShareReceipt): void {
  const existing = readGuideShareReceipts().filter((r) => r.id !== receipt.id);
  existing.push(receipt);
  writeGuideShareReceipts(existing);
}

export function removeGuideShareReceipt(id: string): boolean {
  const existing = readGuideShareReceipts();
  const next = existing.filter((r) => r.id !== id);
  if (next.length === existing.length) return false;
  writeGuideShareReceipts(next);
  return true;
}
