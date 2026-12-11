import type { AdultRepository } from "./repository.js";
import { stashSceneDate, type StashScene } from "./stashdb.js";

/** Upsert a StashDB scene with its studio (and network) and performers; idempotent by StashDB id. */
export async function importStashScene(
  repo: AdultRepository,
  scene: StashScene,
  monitored: boolean
): Promise<string> {
  let studioIdentityId: string | null = null;
  if (scene.studio) {
    const parent = scene.studio.parent
      ? await repo.createStudio({ name: scene.studio.parent.name, stashdbId: scene.studio.parent.id })
      : null;
    studioIdentityId = await repo.createStudio({
      name: scene.studio.name,
      stashdbId: scene.studio.id,
      parentIdentityId: parent,
    });
  }
  const performers = [];
  for (const appearance of scene.performers ?? [])
    performers.push({
      identityId: await repo.createPerformer({
        name: appearance.performer.name,
        disambiguation: appearance.performer.disambiguation ?? null,
        aliases: appearance.performer.aliases ?? [],
        gender: appearance.performer.gender ?? null,
        stashdbId: appearance.performer.id,
      }),
      asName: appearance.as ?? null,
    });
  return repo.createItem({
    kind: "scene",
    title: scene.title?.trim() || `StashDB ${scene.id}`,
    studioIdentityId,
    releaseDate: stashSceneDate(scene),
    code: scene.code ?? null,
    details: scene.details ?? null,
    durationSeconds: scene.duration ?? null,
    stashdbId: scene.id,
    performers,
    monitored,
  });
}
