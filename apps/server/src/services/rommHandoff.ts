import { nowIso, type Db } from "@mediarr/database";
import type { RommClient } from "@mediarr/integrations";
import { sanitizeForEgress } from "@mediarr/networking";

/**
 * RomM handoff (optional): after Mediarr registers games in a platform folder, it asks each enabled
 * RomM connection for a quick scan of the same platforms. What RomM receives is the platform list;
 * RomM reads the files itself and recognises region, revision and disc from the same file names
 * Mediarr read. Mediarr does not write game records or metadata into RomM (RomM has no import API
 * for that), and it never asks for a whole-library scan.
 *
 * Mediarr platforms ("PS1") match RomM platforms by RomM's folder name (fs_slug), ignoring case: it
 * works when RomM reads the same `roms/<platform>` folders. A platform RomM has never seen is
 * listed as unmatched; RomM finds new platforms only in its own "new platforms" scan.
 */
export type RommHandoffState =
  | "started"
  | "busy"
  | "no-worker"
  | "unsupported"
  | "no-matching-platform"
  | "failed";

export interface RommHandoff {
  at: string;
  state: RommHandoffState;
  /** RomM folder names (fs_slug) Mediarr asked RomM to scan */
  platforms: string[];
  /** Mediarr platforms RomM does not know (yet) */
  unmatched: string[];
  taskId: string | null;
  detail: string | null;
}

const key = (integrationId: string) => `romm.lastHandoff.${integrationId}`;

export async function handOverToRomm(
  client: Pick<RommClient, "platforms" | "scanPlatforms">,
  mediarrPlatforms: readonly string[]
): Promise<RommHandoff> {
  const wanted = [...new Set(mediarrPlatforms.map((name) => name.trim()).filter(Boolean))].sort();
  const base = { at: nowIso(), platforms: [] as string[], unmatched: [] as string[], taskId: null, detail: null };
  try {
    const known = await client.platforms();
    const bySlug = new Map(known.map((platform) => [platform.fsSlug.toLowerCase(), platform]));
    const matched = wanted.flatMap((name) => bySlug.get(name.toLowerCase()) ?? []);
    const unmatched = wanted.filter((name) => !bySlug.has(name.toLowerCase()));
    const platforms = matched.map((platform) => platform.fsSlug);
    if (!matched.length) return { ...base, state: "no-matching-platform", unmatched };
    const outcome = await client.scanPlatforms(matched.map((platform) => platform.id));
    return {
      ...base,
      state: outcome.state,
      platforms,
      unmatched,
      taskId: outcome.state === "started" ? outcome.taskId : null,
    };
  } catch (error) {
    return {
      ...base,
      state: "failed",
      detail: sanitizeForEgress(error instanceof Error ? error.message : String(error)).value.slice(0, 300),
    };
  }
}

export async function recordRommHandoff(db: Db, integrationId: string, handoff: RommHandoff): Promise<void> {
  const value = JSON.stringify(handoff);
  const now = nowIso();
  await db
    .insertInto("app_settings")
    .values({ key: key(integrationId), value, updated_at: now })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: now }))
    .execute();
}

export async function readRommHandoffs(db: Db): Promise<Map<string, RommHandoff>> {
  const rows = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "like", "romm.lastHandoff.%")
    .execute();
  const out = new Map<string, RommHandoff>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as RommHandoff;
      if (parsed && typeof parsed.state === "string" && typeof parsed.at === "string")
        out.set(row.key.slice("romm.lastHandoff.".length), parsed);
    } catch {
      // a damaged row is simply not shown
    }
  }
  return out;
}
