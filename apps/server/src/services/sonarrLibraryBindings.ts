import type { Db } from "@mediarr/database";
import { RepresentationProfileRepository } from "@mediarr/domain";

export async function sonarrLibraryBindings(db: Db, root: string) {
  const directory = await db.selectFrom("root_folders").select("id")
    .where("domain", "=", "series").where("path", "=", root).executeTakeFirst();
  const bindings = new Map<string, string | null>();
  if (!directory) return { directory, bindings };
  for (const profile of await new RepresentationProfileRepository(db).list("series")) {
    const [slot] = profile.slots;
    if (profile.slots.length !== 1 || !slot?.required || slot.key !== "default" ||
        slot.rootFolderId !== directory.id || !slot.qualityProfileId) continue;
    const quality = slot.qualityProfileId;
    bindings.set(quality, bindings.has(quality) ? null : profile.id);
  }
  return { directory, bindings };
}
