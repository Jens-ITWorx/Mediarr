import path from "node:path";
import type { ScopedFilmPilotDispatch } from "@mediarr/acquisition";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { ClientConfig, ClientRouter, ScopedFilmPilotBinding } from "@mediarr/download-clients";
import type { EffectCapability } from "@mediarr/effects";
import { realPathAllowingMissing, RemotePathMapper } from "@mediarr/storage";
import { CAPTAIN_MOVIE_REF, CAPTAIN_SLOT } from "./captainPilotStorage.js";
import { importPathMappings } from "./clientPathValidation.js";

const key = "migration.captain-pilot.grab";
const saveRoot = "/Downloading";

interface PilotGrab {
  grabId: string;
  clientId: string;
  infohash: string;
}

async function recorded(db: Db): Promise<PilotGrab | null> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
  if (!row) return null;
  const value = JSON.parse(row.value) as Partial<PilotGrab>;
  if (!value.grabId || !value.clientId || !value.infohash || !/^[a-f0-9]{40}$/.test(value.infohash))
    throw new Error("Invalid Captain Fantastic pilot grab binding.");
  return value as PilotGrab;
}

function binding(config: ClientConfig, infohash: string): ScopedFilmPilotBinding {
  const mapper = new RemotePathMapper(importPathMappings(config.kind, config.settings));
  return {
    expectedInfohash: infohash,
    expectedSavePath: saveRoot,
    async verifyMappedPaths(remoteRoot, remoteContent, files) {
      if (remoteRoot !== saveRoot || files.length !== 1) return false;
      const declaredFile = path.posix.resolve(saveRoot, files[0]!);
      const paths = [remoteContent, declaredFile];
      if (remoteContent !== declaredFile && remoteContent !== path.posix.dirname(declaredFile)) return false;
      if (paths.some(value => !value.startsWith(saveRoot + "/") ||
          path.posix.normalize(value) !== value || mapper.toLocal(value) !== value)) return false;
      try {
        const root = await mapper.resolveContained(saveRoot);
        return root?.path === saveRoot && root.root === saveRoot &&
          (await Promise.all(paths.map(async value => await realPathAllowingMissing(value) === value))).every(Boolean);
      } catch { return false; }
    },
  };
}

export function captainPilotDispatch(
  currentCapability: () => Promise<EffectCapability | null>
): ScopedFilmPilotDispatch {
  return {
    async claim(trx, input) {
      if (!trx.isTransaction || !/^[a-f0-9]{40}$/.test(input.infohash)) return false;
      const existing = await recorded(trx);
      if (existing) {
        const former = await trx.selectFrom("grabs").select("status").where("id", "=", existing.grabId).executeTakeFirst();
        // Abandoned means the orchestrator stopped during preflight, before contacting Deluge.
        if (former?.status !== "abandoned") return false;
      }
      const at = nowIso();
      await trx.insertInto("app_settings")
        .values({ key, value: JSON.stringify(input), updated_at: at })
        .onConflict(conflict => conflict.column("key").doUpdateSet({ value: JSON.stringify(input), updated_at: at }))
        .execute();
      return true;
    },
    async add(capability, routed, input, infohash) {
      const { adapter, config } = routed;
      if (config.kind !== "deluge" || !input.fileContent || !adapter.addScopedFilmPilot || !adapter.resumeScopedFilmPilot)
        throw new Error("The selected release cannot use the scoped Deluge transfer.");
      const expected = binding(config, infohash);
      const staged = await adapter.addScopedFilmPilot(capability, config, {
        fileContent: input.fileContent,
        ...(input.fileName ? { fileName: input.fileName } : {}),
      }, expected);
      if (staged.externalId !== infohash || !staged.paused)
        throw new Error("The expected paused Deluge torrent could not be verified.");
      const resume = await currentCapability();
      if (!resume) throw new Error("Pilot authority changed before resume. The torrent is paused.");
      await adapter.resumeScopedFilmPilot(resume, config, expected);
      return { externalId: infohash };
    },
  };
}

export async function verifyCaptainPilotGrab(db: Db, router: ClientRouter, grabId: string, requireRecorded = false): Promise<boolean> {
  try {
    const grab = await db.selectFrom("grabs").select([
      "resource_ref", "representation_slot_key", "status", "download_client_id", "external_client_job_id",
    ]).where("id", "=", grabId).executeTakeFirst();
    if (grab?.resource_ref !== CAPTAIN_MOVIE_REF) return true;
    const pilot = await recorded(db);
    if (!pilot || pilot.grabId !== grabId) return !requireRecorded;
    if (grab.representation_slot_key !== CAPTAIN_SLOT ||
        !["sent", "downloading", "completed", "imported"].includes(grab.status) ||
        grab.download_client_id !== pilot.clientId || grab.external_client_job_id !== pilot.infohash)
      return false;
    const route = (await router.listConfigured()).find(row => row.config.id === pilot.clientId);
    if (!route || route.config.kind !== "deluge" || !route.adapter.verifyScopedFilmPilot) return false;
    const witness = await route.adapter.verifyScopedFilmPilot(route.config, binding(route.config, pilot.infohash));
    return witness.externalId === pilot.infohash;
  } catch { return false; }
}
