import type { MessageKey } from "../i18n/messages.js";

/** The per-title subtitle profile view (GET /library/:kind/:id/subtitle-profile). */
export interface SubtitleItemProfileView {
  kind: "movie" | "series";
  id: string;
  assignment: { profileId: string; name: string; source: string } | null;
  domainDefault: { profileId: string; name: string } | null;
  profiles: { id: string; name: string }[];
}

/** Which plain sentence explains where the title's subtitle profile comes from. */
export function subtitleChoiceSummary(view: SubtitleItemProfileView): MessageKey {
  if (!view.assignment) return "subtitleChoice.followsHint";
  return view.assignment.source === "bazarr"
    ? "subtitleChoice.fromBazarr"
    : "subtitleChoice.ownHint";
}
