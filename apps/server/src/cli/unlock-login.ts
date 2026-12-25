/**
 * Operator recovery (audit D14): clear the cross-address login lock of one account.
 *
 *   docker exec -u <PUID>:<PGID> mediarr node src/cli/unlock-login.js <username>
 *
 * (From a source checkout: `pnpm --filter @mediarr/server exec tsx src/cli/unlock-login.ts <username>`.)
 *
 * A distributed password spray (20 failures from any mix of addresses) locks an account for the
 * lockout window. The owner can still sign in from an address without failures of its own; this
 * command is the break-glass path when that is not possible. It only deletes the `account:` lock
 * row — per-address limits stay in place and no password or session is touched.
 */
import { pathToFileURL } from "node:url";
import { loadConfig } from "@mediarr/config";
import { createDb, type Db } from "@mediarr/database";
import { LoginRateLimiter } from "../services/loginRateLimit.js";

export async function unlockLogin(db: Db, username: string): Promise<boolean> {
  return new LoginRateLimiter(db).unlockAccount(username);
}

async function main(argv: string[]): Promise<number> {
  const username = argv[0]?.trim();
  if (!username || argv.length !== 1) {
    console.error("usage: node src/cli/unlock-login.js <username>");
    return 2;
  }
  const handle = createDb(loadConfig());
  try {
    const cleared = await unlockLogin(handle.db, username);
    console.log(
      cleared
        ? `cleared the account login lock for "${username}"`
        : `no account login lock was recorded for "${username}"`
    );
    return 0;
  } finally {
    await handle.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  );
}
