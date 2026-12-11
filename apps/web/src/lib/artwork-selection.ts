import { t } from "../i18n/messages.js";
import { z } from "zod";
import { API_V1 } from "@mediarr/contracts";
import { ApiRequestError } from "./api.js";

export type ArtworkDomain = "movie" | "series" | "audiobook" | "book";
/** OM035: book works pick covers from OpenLibrary, like audiobook editions (posters only). */
export const openLibraryArtworkDomain = (domain: ArtworkDomain): boolean => domain === "audiobook" || domain === "book";

const embeddedCoverSchema = z.discriminatedUnion("present", [
  z.object({ present: z.literal(false), source: z.null(), mediaType: z.null(), width: z.null(), height: z.null() }).strict(),
  z.object({
    present: z.literal(true),
    source: z.enum(["sidecar", "embedded-audio", "embedded-epub", "embedded-mobi", "pdf-first-page", "comic-first-page"]),
    mediaType: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
    width: z.number().int().positive().max(100_000).nullable(),
    height: z.number().int().positive().max(100_000).nullable(),
  }).strict(),
]);
export type EmbeddedCover = z.infer<typeof embeddedCoverSchema>;
/** OM035: the read-only embedded/sidecar cover facts; malformed answers are an error. */
export function readEmbeddedCover(value: unknown): EmbeddedCover {
  const parsed = embeddedCoverSchema.safeParse(value);
  if (!parsed.success) throw new Error(t("embeddedCover.invalid"));
  return parsed.data;
}
export type ArtworkKind = "poster" | "backdrop";
export type ArtworkRequest = { domain: ArtworkDomain; id: string; kind: ArtworkKind };
export type ArtworkTarget = {
  domain: ArtworkDomain;
  id: string;
  parentId: string | null;
  title: string;
};
export type ArtworkCandidate = {
  id: string;
  provider: "tmdb" | "openlibrary";
  kind: ArtworkKind;
  previewUrl: string;
  reviewToken: string;
  selected: boolean;
  width?: number | undefined;
  height?: number | undefined;
  language?: string | null | undefined;
};
export type ArtworkSelection = {
  target: ArtworkTarget;
  kind: ArtworkKind;
  sourceRevision: string;
  current: { url: string | null; locked: boolean };
};
export type ArtworkCandidates = ArtworkSelection & {
  candidates: ArtworkCandidate[];
  notice?: string | undefined;
};
export type ArtworkSelectionAck = {
  target: ArtworkTarget;
  kind: ArtworkKind;
  sourceRevision: string;
  artworkUrl: string;
  locked: true;
  selection: { id: string; provider: ArtworkCandidate["provider"] };
};
export type ArtworkReview = {
  actorId: string;
  request: ArtworkRequest;
  target: ArtworkTarget;
  current: { url: string | null; locked: boolean };
  sourceRevision: string;
  candidate: ArtworkCandidate;
  replaceLocked: boolean;
};

const revision = z.string().regex(/^[a-f0-9]{64}$/i);
const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const targetSchema = z
  .object({
    domain: z.enum(["movie", "series", "audiobook", "book"]),
    id,
    parentId: z.string().max(160).nullable(),
    title: z.string().min(1).max(512),
  })
  .strict();
const requestSchema = z.object({
  domain: z.enum(["movie", "series", "audiobook", "book"]),
  id,
  kind: z.enum(["poster", "backdrop"]),
});
const uuid = z.string().uuid();
const candidateSchema = z
  .object({
    id,
    provider: z.enum(["tmdb", "openlibrary"]),
    kind: z.enum(["poster", "backdrop"]),
    previewUrl: z.string().min(1).max(2048),
    reviewToken: uuid,
    selected: z.boolean(),
    width: z.number().int().positive().max(20000).optional(),
    height: z.number().int().positive().max(20000).optional(),
    language: z.string().max(32).nullable().optional(),
  })
  .strict();

function localPath(value: string): URL {
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    /[\u0000-\u0020]/u.test(value)
  )
    throw new Error(t("residual.artwork_url_must_be_an_app_relative_path_329ef0"));
  const url = new URL(value, "http://mediarr.local");
  if (url.origin !== "http://mediarr.local" || url.hash) throw new Error(t("residual.invalid_artwork_url_f410da"));
  return url;
}

function targetArtworkUrl(value: string, request: ArtworkRequest, requireVersion = false): boolean {
  const url = localPath(value);
  const parameters = [...url.searchParams.entries()];
  return (
    url.pathname === `/api/v1/artwork/${request.kind}/${encodeURIComponent(request.id)}` &&
    ((!requireVersion && parameters.length === 0) ||
      (parameters.length === 1 &&
        parameters[0]?.[0] === "v" &&
        /^[a-f0-9]{64}$/i.test(parameters[0][1])))
  );
}

function boundTarget(value: unknown, request: ArtworkRequest): ArtworkTarget {
  const parsed = targetSchema.safeParse(value);
  if (!parsed.success || parsed.data.domain !== request.domain || parsed.data.id !== request.id)
    throw new Error(t("residual.artwork_response_belongs_to_a_different_target_56b4dd"));
  if (
    request.domain === "audiobook"
      ? !uuid.safeParse(parsed.data.parentId).success
      : parsed.data.parentId !== null
  )
    throw new Error(t("residual.artwork_response_has_an_invalid_parent_identity_c139f9"));
  return parsed.data;
}

export function parseArtworkSelection(value: unknown, expected: ArtworkRequest): ArtworkSelection {
  const req = requestSchema.parse(expected);
  const parsed = z
    .object({
      target: z.unknown(),
      kind: z.enum(["poster", "backdrop"]),
      sourceRevision: revision,
      current: z.object({ url: z.string().max(2048).nullable(), locked: z.boolean() }).strict(),
    })
    .strict()
    .safeParse(value);
  if (!parsed.success || parsed.data.kind !== req.kind)
    throw new Error(t("residual.invalid_artwork_selection_response_194dc6"));
  const target = boundTarget(parsed.data.target, req);
  if (openLibraryArtworkDomain(req.domain) && req.kind !== "poster")
    throw new Error(t("residual.audiobooks_only_support_poster_artwork_2b3cfe"));
  if (parsed.data.current.url && !targetArtworkUrl(parsed.data.current.url, req))
    throw new Error(t("residual.current_artwork_url_does_not_belong_to_this_target_d854f6"));
  return { ...parsed.data, target };
}

export function parseArtworkCandidates(
  value: unknown,
  expected: ArtworkRequest
): ArtworkCandidates {
  const req = requestSchema.parse(expected);
  const parsed = z
    .object({
      target: z.unknown(),
      kind: z.enum(["poster", "backdrop"]),
      sourceRevision: revision,
      current: z.object({ url: z.string().max(2048).nullable(), locked: z.boolean() }).strict(),
      candidates: z.array(candidateSchema).max(100),
      notice: z.string().max(500).optional(),
    })
    .strict()
    .safeParse(value);
  if (!parsed.success || parsed.data.kind !== req.kind)
    throw new Error(t("residual.invalid_artwork_candidates_response_559d15"));
  const target = boundTarget(parsed.data.target, req);
  if (openLibraryArtworkDomain(req.domain) && req.kind !== "poster")
    throw new Error(t("residual.audiobooks_only_support_poster_artwork_2b3cfe"));
  if (parsed.data.current.url && !targetArtworkUrl(parsed.data.current.url, req))
    throw new Error(t("residual.current_artwork_url_does_not_belong_to_this_target_d854f6"));
  const provider = openLibraryArtworkDomain(req.domain) ? "openlibrary" : "tmdb";
  const ids = new Set<string>();
  for (const row of parsed.data.candidates) {
    const candidate = candidateSchema.parse(row);
    const preview = localPath(candidate.previewUrl);
    const previewToken = preview.pathname.match(/^\/api\/v1\/artwork\/search\/([^/]+)$/)?.[1];
    if (
      candidate.kind !== req.kind ||
      candidate.provider !== provider ||
      !uuid.safeParse(previewToken).success ||
      preview.search ||
      ids.has(candidate.id)
    )
      throw new Error(t("residual.artwork_candidate_is_not_bound_to_this_request_4a7a9d"));
    ids.add(candidate.id);
  }
  return { ...parsed.data, target, candidates: parsed.data.candidates };
}

export function parseArtworkSelectionAck(
  value: unknown,
  expected: ArtworkRequest
): ArtworkSelectionAck {
  const req = requestSchema.parse(expected);
  const parsed = z
    .object({
      target: z.unknown(),
      kind: z.enum(["poster", "backdrop"]),
      sourceRevision: revision,
      artworkUrl: z.string().max(2048),
      locked: z.literal(true),
      selection: z.object({ id, provider: z.enum(["tmdb", "openlibrary"]) }).strict(),
    })
    .strict()
    .safeParse(value);
  if (!parsed.success || parsed.data.kind !== req.kind)
    throw new Error(t("residual.unverified_artwork_acknowledgement_3d46eb"));
  const target = boundTarget(parsed.data.target, req);
  if (
    openLibraryArtworkDomain(req.domain) !== (parsed.data.selection.provider === "openlibrary") ||
    !targetArtworkUrl(parsed.data.artworkUrl, req, true)
  )
    throw new Error(t("residual.artwork_acknowledgement_is_not_bound_to_the_selected_806356"));
  return { ...parsed.data, target };
}

export function parseArtworkObserve(value: unknown): boolean {
  return z
    .object({
      observe: z.boolean(),
      since: z.iso.datetime().nullable().optional(),
      takeoverMode: z.enum(["observe", "shadow", "partial", "full", "unmanaged"]).optional(),
    })
    .strict()
    .parse(value).observe;
}

export async function postArtworkSelection(
  request: ArtworkRequest,
  body: { reviewToken: string; expectedSourceRevision: string; replaceLocked?: boolean }
): Promise<ArtworkSelectionAck> {
  const response = await fetch(
    `${API_V1}/artwork/${request.domain}/${encodeURIComponent(request.id)}/selection?kind=${request.kind}`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }
  );
  if (response.status !== 200)
    throw new ApiRequestError(
      {
        code: "INTERNAL",
        message: t("residual.artwork_was_not_confirmed_http_value0_refresh_candid_92c4be", { value0: response.status }),
        correlationId: "unknown",
      },
      response.status
    );
  return parseArtworkSelectionAck(await response.json(), request);
}

export function canSelectArtworkCandidate(candidate: ArtworkCandidate): boolean {
  return !candidate.selected;
}

export function canReviewArtworkCandidate(
  candidate: ArtworkCandidate,
  currentLocked: boolean,
  replaceLocked: boolean
): boolean {
  return canSelectArtworkCandidate(candidate) && (!currentLocked || replaceLocked);
}

export function canApplyArtwork(input: {
  sessionReady: boolean;
  actorId: string | null;
  role: string | null;
  observeReady: boolean;
  observe: boolean | null;
  fetching: boolean;
  online: boolean;
  sourceUnchanged: boolean;
}): boolean {
  return (
    input.sessionReady &&
    uuid.safeParse(input.actorId).success &&
    input.role === "admin" &&
    input.observeReady &&
    input.observe === false &&
    !input.fetching &&
    input.online &&
    input.sourceUnchanged
  );
}

const writes = new Map<string, Promise<ArtworkSelectionAck>>();
export function withArtworkSingleFlight(
  request: ArtworkRequest,
  operation: () => Promise<ArtworkSelectionAck>
): Promise<ArtworkSelectionAck> {
  const key = JSON.stringify([request.domain, request.id, request.kind]);
  if (writes.has(key)) return Promise.reject(new Error(t("residual.artwork_update_already_in_progress_0bfe0e")));
  const pending = operation();
  writes.set(key, pending);
  void pending
    .finally(() => {
      if (writes.get(key) === pending) writes.delete(key);
    })
    .catch(() => undefined);
  return pending;
}
