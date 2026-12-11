import { t } from "../i18n/messages.js";

/** ST004: a settings change prepared during Observe (GET /config-drafts). */
export interface ConfigDraft {
  id: string;
  kind: "quality-profile";
  targetId: string;
  label: string;
  payload: Record<string, unknown>;
  baseRevision: string | null;
  actor: { id: string; username: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Fail-closed: an unknown kind or shape is unreadable, so nothing unexpected is ever applied. */
export function parseConfigDrafts(value: unknown): ConfigDraft[] {
  if (!isObject(value) || !Array.isArray(value.drafts)) throw new Error(t("configDrafts.invalid"));
  for (const draft of value.drafts)
    if (
      !isObject(draft) ||
      typeof draft.id !== "string" ||
      draft.kind !== "quality-profile" ||
      typeof draft.targetId !== "string" ||
      typeof draft.label !== "string" ||
      !isObject(draft.payload) ||
      !(draft.baseRevision === null || typeof draft.baseRevision === "string") ||
      typeof draft.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(draft.updatedAt))
    )
      throw new Error(t("configDrafts.invalid"));
  return value.drafts as ConfigDraft[];
}

/** The guarded route a draft is applied through; the draft's base revision guards against overwrites. */
export function applyRequest(draft: ConfigDraft): { path: string; method: "PUT"; body: string } {
  return {
    path: `/policy/profiles/${encodeURIComponent(draft.targetId)}`,
    method: "PUT",
    body: JSON.stringify({ ...draft.payload, expectedUpdatedAt: draft.baseRevision ?? undefined }),
  };
}

export function kindLabel(draft: ConfigDraft): string {
  return t(`configDrafts.kind.${draft.kind}`);
}
