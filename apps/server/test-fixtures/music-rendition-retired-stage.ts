import type { createMusicDesiredFixture } from "./music-rendition-desired.js";
import { createUnstartedMusicDesiredStage } from "./music-rendition-unstarted-stage.js";

/** Real synthetic import and never-started retirement journals; no native codec evidence. */
export async function createRetiredMusicDesiredStage(
  f: Awaited<ReturnType<typeof createMusicDesiredFixture>>
) {
  const stage = await createUnstartedMusicDesiredStage(f);
  const row = await stage.journal.retireUnplaced(stage.id, 0, {
    version: 1,
    actorUserId: stage.bindings.request.actorUserId,
    original: stage.sourceReceipt,
    artifact: null,
  });
  return {
    id: stage.id,
    copyPlanId: stage.copyPlanId,
    sourceFileAssetId: stage.sourceFileAssetId,
    trackId: stage.trackId,
    bindings: stage.bindings,
    origin: stage.origin,
    stagePath: stage.stagePath,
    targetPath: stage.targetPath,
    row,
  };
}
