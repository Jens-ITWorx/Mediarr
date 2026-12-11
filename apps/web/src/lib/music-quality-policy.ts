import { t } from "../i18n/messages.js";
import { z } from "zod";
import { AudioRenditionTargetSchema } from "@mediarr/contracts";

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/.test(value));
const tier = z.enum(["lossless", "lossy"]);
const overrides = z
  .object({
    requireComplete: z.boolean().nullable(),
    minFormatTier: tier.nullable(),
    renditionTarget: AudioRenditionTargetSchema.nullable().optional(),
  })
  .strict();
const source = z.object({ scopeType: text(64), scopeId: text(256).nullable() }).strict();
function validateRenditionState(
  view: {
    effective: { minFormatTier: string; renditionTarget?: { tier: string } | undefined } | null;
    provenance: { renditionTarget?: unknown } | null;
  },
  ctx: z.RefinementCtx
) {
  const target = view.effective?.renditionTarget;
  if (
    Boolean(target) !== Boolean(view.provenance?.renditionTarget) ||
    (target?.tier === "lossy" && view.effective?.minFormatTier === "lossless")
  )
    ctx.addIssue({ code: "custom", get message() { return t("residual.inconsistent_audio_rendition_evidence_9a1dec"); } });
}
const viewSchema = z
  .object({
    albumId: uuid,
    editionId: uuid.nullable(),
    revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    status: z.enum(["ready", "blocked"]),
    effective: z
      .object({
        requireComplete: z.boolean(),
        minFormatTier: tier,
        renditionTarget: AudioRenditionTargetSchema.optional(),
      })
      .strict()
      .nullable(),
    overrides,
    provenance: z
      .object({
        requireComplete: source,
        minFormatTier: source,
        renditionTarget: source.optional(),
      })
      .strict()
      .nullable(),
    access: z.object({ canEdit: z.boolean(), reason: text(1024).nullable() }).strict(),
  })
  .strict()
  .superRefine((view, ctx) => {
    validateRenditionState(view, ctx);
    if (
      view.status === "ready"
        ? !view.editionId || !view.revision || !view.effective || !view.provenance
        : view.revision !== null ||
          view.effective !== null ||
          view.provenance !== null ||
          view.access.canEdit
    )
      ctx.addIssue({ code: "custom", get message() { return t("residual.inconsistent_music_policy_state_91e48b"); } });
  });
export type MusicQualityPolicy = z.infer<typeof viewSchema>;
const artistViewSchema = z
  .object({ ...viewSchema.shape, artistId: uuid })
  .omit({ albumId: true, editionId: true })
  .strict()
  .superRefine((view, ctx) => {
    validateRenditionState(view, ctx);
    if (
      view.status === "ready"
        ? !view.revision || !view.effective || !view.provenance
        : view.revision !== null ||
          view.effective !== null ||
          view.provenance !== null ||
          view.access.canEdit
    )
      ctx.addIssue({ code: "custom", get message() { return t("residual.inconsistent_artist_policy_state_c78ca1"); } });
  });
export type MusicArtistQualityPolicy = z.infer<typeof artistViewSchema>;
export type MusicQualityView = MusicQualityPolicy | MusicArtistQualityPolicy;
export type MusicQualityTarget = { kind: "album"; id: string } | { kind: "artist"; id: string };
export type MusicQualityOverrides = z.infer<typeof overrides>;
const field = z.enum(["requireComplete", "minFormatTier", "renditionTarget"]);
const changeSchema = z
  .object({
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    set: z
      .object({
        requireComplete: z.boolean().optional(),
        minFormatTier: tier.optional(),
        renditionTarget: AudioRenditionTargetSchema.optional(),
      })
      .strict(),
    reset: z.array(field).max(3),
  })
  .strict()
  .refine(
    (change) =>
      Object.keys(change.set).length + change.reset.length > 0 &&
      new Set(change.reset).size === change.reset.length &&
      change.reset.every((key) => !(key in change.set))
  );
export type MusicQualityChange = z.infer<typeof changeSchema>;

export function musicQualityPolicyPath(albumId: string): string {
  if (!uuid.safeParse(albumId).success) throw new Error(t("residual.invalid_album_identity_811da9"));
  return `/music/albums/${albumId}/quality-policy`;
}

export function parseMusicQualityPolicy(value: unknown, albumId: string): MusicQualityPolicy {
  const parsed = viewSchema.safeParse(value);
  if (!parsed.success || parsed.data.albumId !== albumId)
    throw new Error(t("residual.music_quality_policy_could_not_be_verified_de723e"));
  return parsed.data;
}

export function musicQualityTargetPath(target: MusicQualityTarget): string {
  if (target.kind === "album") return musicQualityPolicyPath(target.id);
  return `/music/artists/${uuid.parse(target.id)}/quality-policy`;
}

export function parseMusicQualityView(
  value: unknown,
  target: MusicQualityTarget
): MusicQualityView {
  if (target.kind === "album") return parseMusicQualityPolicy(value, target.id);
  const parsed = artistViewSchema.parse(value);
  if (parsed.artistId !== target.id)
    throw new Error(t("residual.artist_quality_policy_could_not_be_verified_279a58"));
  return parsed;
}

function targetFor(view: MusicQualityView): MusicQualityTarget {
  return "artistId" in view
    ? { kind: "artist", id: view.artistId }
    : { kind: "album", id: view.albumId };
}

export function musicQualityChange(
  view: MusicQualityView,
  desired: MusicQualityOverrides
): MusicQualityChange | null {
  const base = parseMusicQualityView(view, targetFor(view));
  const draft = overrides.parse(desired);
  if (base.status !== "ready" || !base.revision || !base.access.canEdit) return null;
  const set: MusicQualityChange["set"] = {};
  const reset: MusicQualityChange["reset"] = [];
  if (draft.requireComplete !== base.overrides.requireComplete) {
    if (draft.requireComplete === null) reset.push("requireComplete");
    else set.requireComplete = draft.requireComplete;
  }
  if (draft.minFormatTier !== base.overrides.minFormatTier) {
    if (draft.minFormatTier === null) reset.push("minFormatTier");
    else set.minFormatTier = draft.minFormatTier;
  }
  if (
    JSON.stringify(draft.renditionTarget ?? null) !==
    JSON.stringify(base.overrides.renditionTarget ?? null)
  ) {
    if (!draft.renditionTarget) reset.push("renditionTarget");
    else set.renditionTarget = draft.renditionTarget;
  }
  if (!reset.length && !Object.keys(set).length) return null;
  return changeSchema.parse({ expectedRevision: base.revision, set, reset });
}

export function currentMusicQualityChange(
  base: MusicQualityView,
  fresh: MusicQualityView,
  desired: MusicQualityOverrides
): MusicQualityChange {
  const current = parseMusicQualityView(fresh, targetFor(base));
  const reviewed = parseMusicQualityView(base, targetFor(base));
  const change = musicQualityChange(reviewed, desired);
  if (!change || JSON.stringify(reviewed) !== JSON.stringify(current))
    throw new Error(t("residual.music_quality_policy_or_access_changed_review_the_cu_bcdab7"));
  return change;
}

export function parseMusicQualityAcknowledgement(
  value: unknown,
  base: MusicQualityPolicy,
  change: MusicQualityChange
): MusicQualityPolicy {
  return parseMusicQualityPolicy(
    parseMusicScopedQualityAcknowledgement(value, base, change),
    base.albumId
  );
}

export function parseMusicScopedQualityAcknowledgement(
  value: unknown,
  base: MusicQualityView,
  change: MusicQualityChange
): MusicQualityView {
  const ack = parseMusicQualityView(value, targetFor(base));
  const request = changeSchema.parse(change);
  const expected = { ...base.overrides, ...request.set };
  for (const key of request.reset) expected[key] = null;
  if (
    request.expectedRevision !== base.revision ||
    ack.status !== "ready" ||
    ("editionId" in base && (!("editionId" in ack) || ack.editionId !== base.editionId)) ||
    ack.revision === base.revision ||
    ack.overrides.requireComplete !== expected.requireComplete ||
    ack.overrides.minFormatTier !== expected.minFormatTier ||
    JSON.stringify(ack.overrides.renditionTarget ?? null) !==
      JSON.stringify(expected.renditionTarget ?? null)
  )
    throw new Error(t("residual.music_quality_acknowledgement_could_not_be_verified_7959ac"));
  return ack;
}

export function musicQualityFailure(status?: number): string {
  if (status === 401) return t("residual.your_session_expired_sign_in_again_before_editing_285bd9");
  if (status === 403) return t("residual.your_current_account_cannot_edit_this_policy_a720b1");
  if (status === 409) return t("residual.policy_evidence_changed_review_the_refreshed_values__e5d7ea");
  if (status === 503) return t("residual.policy_editing_is_currently_unavailable_1428b4");
  return t("residual.the_save_was_not_confirmed_review_refreshed_values_b_d5e34f");
}

export function musicPolicySourceLabel(scope: string, scopeId?: string | null): string {
  if (
    scope === "source" &&
    scopeId?.startsWith("artist:") &&
    uuid.safeParse(scopeId.slice(7)).success
  )
    return t("musicLibraryPage.artist");
  const labels: Record<string, string> = {
    global: t("importListsPage.global"),
    domain: t("existingLibraryPanel.music"),
    entity: t("musicLibraryPage.album"),
    edition: t("bookDetailPage.edition2"),
    tag: t("musicAlbumRetag.tag"),
    library: t("comicsPage.library"),
    source: t("refreshMusicMetadata.source"),
    representation: t("explorerPage.representation"),
    default: t("settings.profiles.default"),
    defaults: t("settings.profiles.default"),
  };
  return (Object.hasOwn(labels, scope) ? labels[scope] : undefined) ?? "Other scope";
}
