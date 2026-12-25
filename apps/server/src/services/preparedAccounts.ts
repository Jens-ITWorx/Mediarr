import type { SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import { readPrivateSetupFile } from "./localPlexSetup.js";
import { readLocalSourceLinks } from "./localSourceLinks.js";
import { keptSourceKey, sourceLocation, type SourceApp } from "./sourceLinks.js";

export const PREPARED_ACCOUNTS_FILE = "/dev/shm/mediarr-prepared-accounts.json";

const settingName = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).refine((name) => !/^mediarr/i.test(name));
const preparedAccounts = z.strictObject({
  accounts: z.array(z.strictObject({
    kind: z.enum(["indexer", "slskd"]),
    /** the address the account belongs to: a proxied indexer's current one, or the slskd server */
    url: z.url().max(2000).refine((url) => /^https?:$/.test(new URL(url).protocol)),
    settings: z.record(settingName, z.string().min(1).max(8000)),
  })).min(1).max(200),
}).refine(({ accounts }) =>
  new Set(accounts.map(({ kind, url }) => `${kind}|${sourceLocation(url)}`)).size === accounts.length);

export type PreparedAccount = z.infer<typeof preparedAccounts>["accounts"][number];

export function parsePreparedAccounts(bytes: Buffer): { revision: string; accounts: PreparedAccount[] } | null {
  try {
    const { accounts } = preparedAccounts.parse(JSON.parse(bytes.toString("utf8")));
    return { revision: createHash("sha256").update(bytes).digest("hex"), accounts };
  } catch {
    return null;
  }
}

export async function readPreparedAccounts() {
  const bytes = await readPrivateSetupFile(PREPARED_ACCOUNTS_FILE);
  return bytes ? parsePreparedAccounts(bytes) : null;
}

export async function discardPreparedAccounts(): Promise<void> {
  await unlink(PREPARED_ACCOUNTS_FILE).catch(() => undefined);
}

const used = { revision: "", accounts: new Set<string>() };

/**
 * The account a local administrator prepared in the container's private tmpfs, taken straight from
 * the old app's own configuration on the host. Its values never cross the browser: a caller names
 * only the address it is for, and the file goes once every account in it was used.
 */
export async function preparedAccount(kind: PreparedAccount["kind"], url: string): Promise<PreparedAccount | null> {
  const location = sourceLocation(url);
  return (await readPreparedAccounts())?.accounts
    .find((account) => account.kind === kind && sourceLocation(account.url) === location) ?? null;
}

/** Call after the account was stored sealed. */
export async function markPreparedAccountUsed(account: PreparedAccount): Promise<void> {
  const prepared = await readPreparedAccounts();
  if (!prepared) return;
  if (used.revision !== prepared.revision) {
    used.revision = prepared.revision;
    used.accounts.clear();
  }
  used.accounts.add(`${account.kind}|${sourceLocation(account.url)}`);
  if (prepared.accounts.every(({ kind, url }) => used.accounts.has(`${kind}|${sourceLocation(url)}`)))
    await discardPreparedAccounts();
}

/**
 * The key of an old app for one reviewed step: typed by the operator, kept with its source link, or
 * prepared on the server for the first import, when there is no kept link yet.
 */
export async function donorKey(
  db: Db, cipher: SecretBox | undefined, app: SourceApp, url: string, typed: string | undefined
): Promise<string> {
  const location = sourceLocation(url);
  const key = typed
    ?? await keptSourceKey(db, cipher, app, url)
    ?? (await readLocalSourceLinks())?.stage.links
      .find((link) => link.app === app && sourceLocation(link.url) === location)?.apiKey;
  if (!key)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      "Enter the API key of this app, keep it as a source, or prepare its key on the server.",
      400,
      { reason: "DONOR_KEY_MISSING" }
    );
  return key;
}
