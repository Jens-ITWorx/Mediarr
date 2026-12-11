import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { isWithin, observeMountContext } from "@mediarr/storage";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { createBackup, verifyBackup } from "../services/backup.js";
import { currentAdminRegistrationRoot } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import type { Runtime } from "../services/runtime.js";

const endpoint = "/migration/registration-roots";
const domainSchema = z.enum(["music", "book", "audiobook"]);
const query = z.strictObject({ domain: domainSchema });
const body = query.extend({ revision: z.string().regex(/^[a-f0-9]{64}$/) });
type Domain = z.infer<typeof domainSchema>;
type Config = Pick<AppConfig, "dataDir" | "database" | "mediaRoots">;
const labels: Record<Domain, string> = { music: "Music", book: "Books", audiobook: "Audiobooks" };

function conflict(message: ConstructorParameters<typeof AppError>[1]): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

async function reviewRoot(db: Db, runtime: Runtime, config: Config, domain: Domain) {
  const configured = config.mediaRoots?.[domain];
  const registered = runtime.workbench.roots().filter(root => root.id === `library:${domain}` && root.kind === "library" && root.domain === domain);
  if (!configured || !path.isAbsolute(configured) || registered.length !== 1 || registered[0]?.path !== configured)
    conflict(applicationMessage("apiMessage.registrationRootNotConfigured"));
  const root = path.resolve(configured);
  const witness = await Promise.all([realpath(root), realpath(config.dataDir), lstat(root, { bigint: true }), access(root, constants.R_OK | constants.X_OK)])
    .catch(() => null);
  if (!witness) conflict(applicationMessage("apiMessage.library_folder_is_unavailable_check_820605c6f5"));
  const [canonical, dataDir, info] = witness;
  if (!info.isDirectory() || path.relative(root, canonical) !== "" || isWithin(dataDir, canonical) || isWithin(canonical, dataDir))
    conflict(applicationMessage("apiMessage.registrationRootNotConfigured"));
  const identity = { deviceId: String(info.dev), inode: String(info.ino) };
  const mount = process.platform === "linux" ? await observeMountContext(canonical, "dir", identity) : identity;
  if (!mount) conflict(applicationMessage("apiMessage.library_folder_is_unavailable_check_820605c6f5"));
  const revision = createHash("sha256").update(JSON.stringify({ domain, canonical, mount, birthtime: String(info.birthtimeNs) })).digest("hex");
  const existing = await db.selectFrom("root_folders").select("id").where("domain", "=", domain).where("path", "=", root).executeTakeFirst();
  return { domain, path: root, registeredId: existing?.id ?? null, revision };
}

export function registerRegistrationRoots(app: FastifyInstance, db: Db, runtime: Runtime, config: Config): void {
  app.get(endpoint, { schema: { querystring: query, tags: ["migration"] } }, async req => {
    await currentAdminReadScope(req, db);
    return reviewRoot(db, runtime, config, (req.query as z.infer<typeof query>).domain);
  });
  app.post(endpoint, { schema: { body, tags: ["migration"] } }, async req => {
    const actor = requireAdmin(req);
    const authorize = currentAdminRegistrationRoot(req, runtime);
    const { domain, revision } = req.body as z.infer<typeof body>;
    const reviewed = async (tx: Db) => {
      await authorize(tx);
      const current = await reviewRoot(tx, runtime, config, domain);
      if (current.revision !== revision) conflict(applicationMessage("apiMessage.registrationRootChanged"));
      return current;
    };
    const before = await db.transaction().execute(reviewed);
    if (before.registeredId) return { ...before, created: false, backup: null };

    await runtime.effectBroker.require("FILESYSTEM_WRITE", "migration.arr.backup");
    const backup = await createBackup(db, config);
    if (!(await verifyBackup(config, backup.name)).ok)
      conflict(applicationMessage("apiMessage.registrationRootBackupUnverified"));

    return db.transaction().execute(async tx => {
      const current = await reviewed(tx);
      if (current.registeredId) return { ...current, created: false, backup: null };
      const inserted = await tx.insertInto("root_folders")
        .values({ id: randomUUID(), domain, path: current.path, label: labels[domain], created_at: nowIso() })
        .onConflict(conflict => conflict.columns(["domain", "path"]).doNothing())
        .returning("id").executeTakeFirst();
      if (!inserted) {
        const row = await tx.selectFrom("root_folders").select("id")
          .where("domain", "=", domain).where("path", "=", current.path).executeTakeFirstOrThrow();
        return { ...current, registeredId: row.id, created: false, backup: null };
      }
      await new EventLog(tx).append("migration.library_root.prepared", {
        correlationId: req.id,
        payload: { domain, rootId: inserted.id, backup: backup.name, actorUserId: actor.id },
      });
      return { ...current, registeredId: inserted.id, created: true, backup: backup.name };
    });
  });
}
