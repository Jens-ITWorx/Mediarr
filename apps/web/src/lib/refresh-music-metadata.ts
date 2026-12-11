import { t } from "../i18n/messages.js";
import { z } from "zod";
import { albumDateCandidateFields, isPartialCalendarDate } from "@mediarr/contracts";

const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !!v.trim() && !/\p{Cc}/u.test(v));
const year = z.number().int().min(1).max(9999);
const calendarDate = z.string().refine(isPartialCalendarDate);
const date = z.string().max(64).datetime({ offset: true });
const source = {
  sourceProvider: text(256),
  sourceId: text(1024).nullable(),
  fetchedAt: date,
  confidence: z.number().min(0).max(1),
  locked: z.boolean(),
  stale: z.boolean(),
};
const snapshot = z
  .object({
    identityId: uuid,
    domain: z.literal("album"),
    title: text(1000),
    year: year.nullable(),
    firstReleaseDate: calendarDate.nullable(),
    revision,
    fields: z
      .object({
        title: z
          .object({ field: z.literal("title"), value: text(1000), ...source })
          .strict()
          .nullable(),
        year: z
          .object({ field: z.literal("year"), value: year.nullable(), ...source })
          .strict()
          .nullable(),
        firstReleaseDate: z
          .object({
            field: z.literal("firstReleaseDate"),
            value: calendarDate.nullable(),
            ...source,
          })
          .strict()
          .nullable(),
      })
      .strict(),
  })
  .strict()
  .refine(
    (value) =>
      value.firstReleaseDate === null || Number(value.firstReleaseDate.slice(0, 4)) === value.year
  );
const baseSchema = z
  .object({
    albumId: uuid,
    provider: z.literal("musicbrainz"),
    releaseGroupMbid: uuid.nullable(),
    revision,
    metadata: snapshot,
    access: z.object({ canFetch: z.boolean(), reason: text(1024).nullable() }).strict(),
  })
  .strict()
  .refine((v) => !v.access.canFetch || (v.releaseGroupMbid !== null && v.access.reason === null));
const proposalSchema = z
  .object({
    albumId: uuid,
    jobId: uuid,
    revision,
    status: z.enum([
      "queued",
      "running",
      "succeeded",
      "failed",
      "cancelled",
      "suppressed",
      "applied",
    ]),
    provider: z.literal("musicbrainz"),
    receivedAt: date.nullable(),
    metadata: snapshot,
    proposal: z
      .object({
        title: text(1000),
        year: year.optional(),
        firstReleaseDate: calendarDate.optional(),
        confidence: z.number().min(0).max(1),
      })
      .strict()
      .refine(
        (value) =>
          value.year === undefined ||
          value.firstReleaseDate === undefined ||
          Number(value.firstReleaseDate.slice(0, 4)) === value.year
      )
      .nullable(),
    access: z.object({ canApply: z.boolean(), reason: text(1024).nullable() }).strict(),
  })
  .strict()
  .refine(
    (v) =>
      (v.status === "succeeded" || v.status === "applied"
        ? !!v.proposal && !!v.receivedAt
        : v.proposal === null && v.receivedAt === null) &&
      (!v.access.canApply || (v.status === "succeeded" && v.access.reason === null)) &&
      (v.status !== "suppressed" || v.access.reason !== null)
  );
export type MusicMetadataRefresh = z.infer<typeof baseSchema>;
export type MusicMetadataProposal = z.infer<typeof proposalSchema>;
export type MusicRefreshSnapshot = z.infer<typeof snapshot>;

export function musicMetadataRefreshPath(albumId: string): string {
  return `/music/albums/${uuid.parse(albumId)}/metadata-refresh`;
}
export function parseMusicMetadataRefresh(raw: unknown, albumId: string): MusicMetadataRefresh {
  const view = baseSchema.parse(raw);
  if (view.albumId !== albumId || view.metadata.identityId !== albumId)
    throw new Error(t("residual.wrong_album_evidence_fc2ff0"));
  return view;
}
export function parseMusicMetadataProposal(
  raw: unknown,
  albumId: string,
  jobId: string
): MusicMetadataProposal {
  const view = proposalSchema.parse(raw);
  if (view.albumId !== albumId || view.metadata.identityId !== albumId || view.jobId !== jobId)
    throw new Error(t("residual.wrong_proposal_evidence_9827ff"));
  return view;
}
export function sameMusicMetadataReview(
  a: MusicMetadataRefresh | MusicMetadataProposal,
  b: MusicMetadataRefresh | MusicMetadataProposal
): boolean {
  // Parsers construct the same ordered shape, independent of wire property order.
  return JSON.stringify(a) === JSON.stringify(b);
}
export function musicMetadataProposalCurrent(
  view: MusicMetadataProposal,
  now = Date.now()
): boolean {
  if (!view.access.canApply || view.status !== "succeeded" || !view.receivedAt || !view.proposal)
    return false;
  const received = Date.parse(view.receivedAt);
  return received <= now + 30_000 && now - received <= 15 * 60_000;
}
export function parseMusicMetadataQueueAck(raw: unknown, albumId: string) {
  const ack = z
    .object({
      albumId: uuid,
      jobId: uuid,
      status: z.literal("queued"),
      disposition: z.enum(["queued", "reused"]),
    })
    .strict()
    .parse(raw);
  if (ack.albumId !== albumId) throw new Error(t("residual.wrong_queued_album_adfb07"));
  return ack;
}
export function parseMusicMetadataApplyAck(raw: unknown, reviewed: MusicMetadataProposal) {
  const name = z.enum(["title", "year", "firstReleaseDate"]);
  const ack = z
    .object({
      albumId: uuid,
      jobId: uuid,
      status: z.literal("applied"),
      applied: z.array(name).max(3),
      candidates: z.array(name).max(3),
      metadata: snapshot,
    })
    .strict()
    .parse(raw);
  if (
    ack.albumId !== reviewed.albumId ||
    ack.jobId !== reviewed.jobId ||
    ack.metadata.identityId !== reviewed.albumId ||
    !reviewed.proposal
  )
    throw new Error(t("residual.wrong_applied_proposal_29d54e"));
  const supplied = (["title", "year", "firstReleaseDate"] as const).filter(
    (field) => reviewed.proposal![field] !== undefined
  );
  const outcomes = [...ack.applied, ...ack.candidates];
  if (
    outcomes.length !== supplied.length ||
    new Set(outcomes).size !== outcomes.length ||
    supplied.some((field) => !outcomes.includes(field))
  )
    throw new Error(t("residual.incomplete_field_acknowledgement_5d5add"));
  const candidates = musicMetadataCandidateFields(reviewed.metadata, reviewed.proposal);
  for (const field of ["title", "year", "firstReleaseDate"] as const) {
    const previous = reviewed.metadata.fields[field];
    const next = ack.metadata.fields[field];
    const expected = reviewed.proposal[field];
    if (expected !== undefined && ack.candidates.includes(field) !== candidates.includes(field))
      throw new Error(t("residual.unexpected_field_outcome_59f13a"));
    if (ack.applied.includes(field)) {
      if (
        previous?.locked ||
        expected === undefined ||
        ack.metadata[field] !== expected ||
        next?.value !== expected ||
        next.locked ||
        next.stale !== false ||
        next.sourceProvider !== "musicbrainz" ||
        !uuid.safeParse(next.sourceId).success ||
        next.confidence !== reviewed.proposal.confidence ||
        next.fetchedAt !== reviewed.receivedAt
      )
        throw new Error(t("residual.unproven_canonical_result_7f7ed5"));
    } else if (
      ack.metadata[field] !== reviewed.metadata[field] ||
      JSON.stringify(previous) !== JSON.stringify(next)
    ) {
      throw new Error(t("residual.unreviewed_field_changed_329853"));
    }
  }
  return ack;
}
export function musicMetadataCandidateFields(
  current: MusicRefreshSnapshot,
  changes: NonNullable<MusicMetadataProposal["proposal"]>
): Array<"title" | "year" | "firstReleaseDate"> {
  return [
    ...(current.fields.title?.locked ? ["title" as const] : []),
    ...albumDateCandidateFields(
      {
        year: current.year,
        firstReleaseDate: current.firstReleaseDate,
        yearLocked: current.fields.year?.locked ?? false,
        dateLocked: current.fields.firstReleaseDate?.locked ?? false,
      },
      {
        ...(changes.year !== undefined ? { year: changes.year } : {}),
        ...(changes.firstReleaseDate !== undefined
          ? { firstReleaseDate: changes.firstReleaseDate }
          : {}),
      }
    ),
  ];
}
export function musicMetadataRefreshFailure(status?: number): string {
  if (status === 401 || status === 403)
    return t("residual.current_access_does_not_permit_this_action_reload_be_4827e9");
  if (status === 409) return t("residual.album_or_proposal_evidence_changed_reload_and_review_9dc90b");
  if (status === 503)
    return t("residual.metadata_refresh_is_currently_unavailable_reload_bef_dc7f72");
  return t("residual.the_request_outcome_could_not_be_confirmed_reload_be_3106e6");
}
