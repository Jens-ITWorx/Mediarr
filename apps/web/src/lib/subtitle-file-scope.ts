import { t } from "../i18n/messages.js";
export interface SubtitleFileContext {
  id: string;
  path: string;
  analyzed: boolean;
}

/** An explicit manual choice must never receive a fallback profile's targets. */
export function assertSubtitleTargetProfile(
  expectedId: string | undefined,
  profile: { id: string } | null
): void {
  if (expectedId !== undefined && profile?.id !== expectedId)
    throw new Error(
      t("residual.subtitle_targets_do_not_match_the_selected_language__3c8007")
    );
}

/** A scoped inventory must never silently become the global picker. */
export function assertSubtitleFileScope(
  expectedId: string | undefined,
  file: SubtitleFileContext | undefined,
  entries: ReadonlyArray<{ mediaFileAssetId: string }>
): void {
  if (
    expectedId !== undefined &&
    (file?.id !== expectedId || entries.some((entry) => entry.mediaFileAssetId !== expectedId))
  ) {
    throw new Error(
      t("residual.subtitle_inventory_does_not_match_the_selected_media_0bc967")
    );
  }
}
