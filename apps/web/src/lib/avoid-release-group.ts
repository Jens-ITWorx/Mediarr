import type { ReleaseRestrictionSpec } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { releaseGroupFromTitle } from "./release-group-reputation.js";

/**
 * OP090 — "always avoid this release group" from a blocklist entry: a global Reject release
 * restriction that matches the scene-style group tail ("…-GROUP", optionally with an extension).
 * The group comes from the same reading FE061 uses; a title without a clear group offers nothing.
 */
export function avoidGroupSpec(releaseTitle: string): { group: string; spec: ReleaseRestrictionSpec } | null {
  const group = releaseGroupFromTitle(releaseTitle);
  if (!group || !/^[A-Za-z0-9]{2,20}$/.test(group)) return null;
  return {
    group,
    spec: {
      name: t("avoidGroup.ruleName", { group }).slice(0, 120),
      enabled: true,
      mode: "reject",
      scope: { type: "global", id: null },
      alternatives: [{ type: "regex", value: `-${group}(\\.[a-z0-9]{2,4})?$`, flags: "i" }],
      preferenceScore: 0,
    },
  };
}

/** Whether the server's preview evaluation says the rule rejects the tested title. */
export function previewRejects(evaluation: { rejections: readonly string[] } | null | undefined): boolean {
  return Boolean(evaluation && evaluation.rejections.length > 0);
}
