import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { ACTIVE_GRAB_STATUSES } from "@mediarr/contracts/list-responses";
import { nowIso, sql, type Db } from "@mediarr/database";
import {
  normalizeRepresentationSlot, RepresentationProfileRepository,
  validateRepresentationProfileBindings, withRepresentationWrite, type RepresentationSlot,
} from "@mediarr/domain";
import { EventLog } from "@mediarr/jobs";
import { arrProfileRootRepairKey, type ArrProfileRootRepair } from "@mediarr/migration";
import { isWithin, observeMountContext } from "@mediarr/storage";
import { resolveRootMoveTarget } from "./rootMove.js";
import type { Runtime } from "./runtime.js";

const domains = [
  { domain: "movie", app: "radarr", owners: "movies", legacy: "/config/media/movies" },
  { domain: "series", app: "sonarr", owners: "series", legacy: "/config/media/tv" },
] as const;
type RootRuntime = Pick<Runtime, "workbench" | "libraryRoots">;
export type ArrProfileRootScope = "imported" | "defaults";

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

async function review(db: Db, runtime: RootRuntime, dataDir: string, scope: ArrProfileRootScope) {
  const entries = [];
  const defaults = scope === "defaults";
  const configRoot = await realpath(dataDir);
  for (const { domain, app, owners, legacy } of domains) {
    const target = runtime.libraryRoots[domain];
    if (!path.isAbsolute(target) || target === legacy) conflict("The canonical Arr destination is not configured.");
    const roots = await db.selectFrom("root_folders").select(["id", "path"])
      .where("domain", "=", domain).where("path", "in", [legacy, target]).execute();
    const former = roots.find(root => root.path === legacy);
    const next = roots.find(root => root.path === target);
    if (!former || !next) conflict("The old and new Arr roots must be uniquely registered.");
    const destination = await resolveRootMoveTarget(db, runtime.workbench.roots(), domain, next.id, { metadataOnly: true });
    const opened = await stat(target, { bigint: true });
    const identity = { deviceId: String(opened.dev), inode: String(opened.ino) };
    const mount = process.platform === "linux" ? await observeMountContext(target, "dir", identity) : identity;
    const realTarget = await realpath(target);
    if (!mount || !opened.isDirectory() || path.relative(target, realTarget) !== "")
      conflict("The Arr destination has no canonical mount.");
    if (isWithin(configRoot, realTarget) || isWithin(realTarget, configRoot))
      conflict("The Arr destination overlaps the application configuration volume.");

    let candidates = db.selectFrom("representation_profiles").selectAll()
      .where("domain", "=", domain).where("is_default", "=", defaults ? 1 : 0);
    if (!defaults) candidates = candidates.where("name", "like", `Arr ${app} %`);
    const setups = await candidates.orderBy("id").execute();
    for (const row of setups) {
      const slots = JSON.parse(row.slots) as RepresentationSlot[];
      if (!slots.some(slot => slot.rootFolderId === former.id)) continue;
      const source = row.name.match(new RegExp(`^Arr ${app} ([0-9]+) ${domain} · [a-f0-9]{20}$`));
      const [slot] = slots;
      if ((!defaults && !source) || slots.length !== 1 || slot?.key !== "default" || !slot.required ||
          (!defaults && !slot.qualityProfileId) || slot.rootFolderId !== former.id)
        conflict("A setup uses a different layout and needs individual review.");
      const ownerMatches = (alias: string) => {
        const selected = sql.ref(`${alias}.representation_profile_id`);
        return defaults ? sql<boolean>`(${selected} = ${row.id} or ${selected} is null)`
          : sql<boolean>`${selected} = ${row.id}`;
      };
      const assigned = defaults
        ? await sql<{ id: string; sourceId: null; profile: null }>`
          SELECT o.identity_id AS id, null AS "sourceId", null AS profile
          FROM ${sql.table(owners)} o WHERE ${ownerMatches("o")} ORDER BY o.identity_id
        `.execute(db)
        : await sql<{ id: string; sourceId: string | null; profile: string | null }>`
        SELECT o.identity_id AS id, m.source_id AS "sourceId", m.value AS profile
        FROM ${sql.table(owners)} o
        LEFT JOIN metadata_fields m ON m.identity_id = o.identity_id
          AND m.field = 'arrProfileImport' AND m.source_provider = 'arr-migration'
        WHERE ${ownerMatches("o")}
        ORDER BY o.identity_id
      `.execute(db);
      const receiptKey = arrProfileRootRepairKey(row.id);
      let repair: ArrProfileRootRepair | undefined;
      if (!defaults) {
        if (!assigned.rows.length) continue;
        const sourceKey = assigned.rows[0]!.sourceId;
        if (!sourceKey || assigned.rows.some(owner => {
          const mark = JSON.parse(owner.profile ?? "null") as { key?: string; app?: string; sourceId?: number } | null;
          return owner.sourceId !== sourceKey || mark?.key !== sourceKey || mark.app !== app ||
            mark.sourceId !== Number(source?.[1]);
        })) conflict("The setup has an ambiguous assignment or Arr source.");
        if (await db.selectFrom("app_settings").select("key").where("key", "=", receiptKey).executeTakeFirst())
          conflict("This profile already has a different recorded repair.");
        repair = { sourceKey, previousRootFolderId: former.id, rootFolderId: next.id };
      }

      await validateRepresentationProfileBindings(db, domain, row.id);
      const belongs = (table: "grabs" | "acquisition_delays") => {
        const ref = sql.ref(table + ".resource_ref");
        return domain === "movie" ? sql<boolean>`exists (
          select 1 from movies m where ${ownerMatches("m")}
            and ${ref} = 'movie:' || m.identity_id
        )` : sql<boolean>`exists (
          select 1 from series s where ${ownerMatches("s")}
            and (${ref} = 'series:' || s.identity_id
              or ${ref} like 'season:' || s.identity_id || ':%'
              or ${ref} like 'seasons:' || s.identity_id || ':%'
              or exists (select 1 from episodes e where e.series_identity_id = s.identity_id
                and ${ref} = 'episode:' || e.identity_id))
        )`;
      };
      const activeGrab = await db.selectFrom("grabs").select("id")
        .where("status", "in", [...ACTIVE_GRAB_STATUSES]).where(belongs("grabs")).executeTakeFirst();
      const delay = await db.selectFrom("acquisition_delays").select("id")
        .where("state", "in", ["pending", "running"]).where(belongs("acquisition_delays")).executeTakeFirst();
      if (activeGrab || delay) conflict("An assigned title still has a download or import in progress.");
      const realized = domain === "movie"
        ? await db.selectFrom("movie_representations as r")
          .innerJoin("movie_editions as e", "e.id", "r.edition_id")
          .innerJoin("movies as m", "m.identity_id", "e.movie_identity_id")
          .select(["r.id", "r.root_folder_id", "r.slot_key"])
          .where(ownerMatches("m")).orderBy("r.id").execute()
        : await db.selectFrom("episode_representations as r")
          .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
          .innerJoin("series as s", "s.identity_id", "e.series_identity_id")
          .select(["r.id", "r.root_folder_id", "r.slot_key"])
          .where(ownerMatches("s")).orderBy("r.id").execute();
      if (realized.some(rep => rep.root_folder_id !== next.id || rep.slot_key !== slot.key))
        conflict("An existing representation has a different pinned destination. Review it separately.");

      entries.push({ row, assigned: assigned.rows, realized, mount, destination,
        repair, receiptKey, legacy, target, slots: [normalizeRepresentationSlot({ ...slot, rootFolderId: next.id })] });
    }
  }
  const revision = createHash("sha256").update(JSON.stringify({ scope, entries })).digest("hex");
  return {
    revision, entries, profiles: entries.map(entry => ({
      id: entry.row.id, name: entry.row.name, from: entry.legacy, to: entry.target,
      assigned: entry.assigned.length,
    })),
  };
}

export async function reviewArrProfileRoots(db: Db, runtime: RootRuntime, dataDir: string, scope: ArrProfileRootScope) {
  const { revision, profiles } = await review(db, runtime, dataDir, scope);
  return { revision, profiles };
}

export async function applyArrProfileRoots(
  db: Db, runtime: RootRuntime, dataDir: string,
  input: { scope: ArrProfileRootScope; revision: string; backup: string; actor: string; correlationId: string },
  authorize: (trx: Db) => Promise<void>
) {
  return db.transaction().execute(async trx => {
    await authorize(trx);
    return withRepresentationWrite(trx, async locked => {
      const result = await review(locked, runtime, dataDir, input.scope);
      if (result.revision !== input.revision || result.entries.length === 0)
        conflict("The profile destinations changed. Review them again.");
      for (const entry of result.entries) {
        await new RepresentationProfileRepository(locked).update(entry.row.id, { slots: entry.slots });
        await validateRepresentationProfileBindings(locked, entry.row.domain, entry.row.id);
        if (entry.repair) {
          await locked.insertInto("app_settings").values({
            key: entry.receiptKey, value: JSON.stringify(entry.repair), updated_at: nowIso(),
          }).execute();
        }
      }
      await new EventLog(locked).append("migration.arr.profile_roots_prepared", {
        correlationId: input.correlationId,
        payload: { scope: input.scope, profiles: result.profiles, backup: input.backup, actorUserId: input.actor },
      });
      return { profiles: result.profiles, backup: input.backup };
    });
  });
}
