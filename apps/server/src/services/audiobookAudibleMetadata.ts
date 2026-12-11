import { createHash, randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { AbsAudibleMetadata } from "@mediarr/integrations";
import {
  getAudiobookChapterMetadata,
  getAudiobookEditionIdentityMetadata,
  saveAudiobookChapterMetadata,
  saveAudiobookEditionIdentityMetadata,
  type ChapterInput,
} from "@mediarr/audiobooks";
import type { RegisteredRoot } from "@mediarr/storage";
import { approvedAudibleCover } from "./artwork-selection-evidence.js";
import { searchArtworkUrl } from "../routes/artwork.js";
import {
  audiobookAudibleArtworkSnapshot,
  saveAudiobookAudibleArtwork,
} from "./artworkSelection.js";
import {
  audiobookChapterSourceSnapshot,
  compareAudiobookChapterTitles,
} from "./audiobookChapterTitles.js";

export type AudibleMetadataRead = (
  integrationId: string,
  asin: string,
  region: string,
  signal?: AbortSignal
) => Promise<AbsAudibleMetadata | null>;
export type AudibleProposalInput = {
  integrationId: string;
  asin: string;
  representationId: string;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function changed(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    "Audible proposal or current edition evidence changed. Refresh and review again.",
    409
  );
}
async function binding(db: Db, editionId: string, input: AudibleProposalInput) {
  const integration = await db
    .selectFrom("integrations")
    .select(["id", "kind", "settings", "enabled"])
    .where("id", "=", input.integrationId)
    .executeTakeFirst();
  if (!integration || integration.kind !== "audiobookshelf" || integration.enabled !== 1)
    throw new AppError(ErrorCode.CONFLICT, "Choose an enabled Audiobookshelf integration.", 409);
  // Preserve alias evidence verbatim; Amazon print/e-book aliases never stand in for Audible.
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["id", "identity_id", "provider", "value", "verified_at", "confidence"])
    .where("namespace", "=", "audible.asin")
    .where("value", "=", input.asin)
    .limit(2)
    .execute();
  return {
    revision: digest({ integration, aliases }),
    exactAlias: aliases.length === 1 && aliases[0]!.identity_id === editionId,
  };
}
type Receipt = {
  db: Db;
  editionId: string;
  input: AudibleProposalInput;
  actor: string;
  expires: number;
  binding: string;
  source: string;
  chapterRevision: string;
  identityRevision: string;
  chapters: ChapterInput[] | null;
  narrator: string | null;
  cover: string | null;
  coverRevision: string;
};
const receipts = new Map<string, Receipt>();

/** Explicit provider read only. No identity adoption, jobs, image fetches or durable changes. */
export async function previewAudiobookAudibleMetadata(
  db: Db,
  editionId: string,
  input: AudibleProposalInput,
  actor: string,
  roots: () => RegisteredRoot[],
  read: AudibleMetadataRead,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const initial = await binding(db, editionId, input);
  const current = await getAudiobookChapterMetadata(db, editionId),
    identity = await getAudiobookEditionIdentityMetadata(db, editionId);
  const artwork = await audiobookAudibleArtworkSnapshot(db, editionId, roots());
  const source = await audiobookChapterSourceSnapshot(
    db,
    editionId,
    input.representationId,
    roots(),
    true
  );
  signal?.throwIfAborted();
  const metadata = await read(input.integrationId, input.asin, "us", signal);
  signal?.throwIfAborted();
  if (
    (await binding(db, editionId, input)).revision !== initial.revision ||
    (await getAudiobookChapterMetadata(db, editionId)).revision !== current.revision ||
    (await getAudiobookEditionIdentityMetadata(db, editionId)).revision !== identity.revision ||
    (await audiobookChapterSourceSnapshot(db, editionId, input.representationId, roots(), true))
      .materialRevision !== source.materialRevision
  )
    changed();
  const reasonCodes = [...source.reasonCodes];
  if (!initial.exactAlias) reasonCodes.push("exact-edition-asin-required");
  if (!metadata || metadata.asin !== input.asin)
    reasonCodes.push("exact-provider-asin-unavailable");
  let chapters: ChapterInput[] | null = null;
  let changes: ReturnType<typeof compareAudiobookChapterTitles>["changes"] = [];
  const chapterReasons: string[] = [];
  if (
    metadata?.asin === input.asin &&
    metadata.chapters &&
    metadata.runtimeSeconds !== null &&
    current.totalDurationSeconds !== null &&
    Math.abs(metadata.runtimeSeconds - current.totalDurationSeconds) <= 0.001
  ) {
    const candidates = metadata.chapters.map((chapter, idx) => {
      const part = source.candidates.filter(
        (part) =>
          chapter.startSeconds >= part.startSeconds - 0.001 &&
          chapter.endSeconds <= (part.endSeconds ?? -1) + 0.001
      );
      if (part.length !== 1) chapterReasons.push("provider-chapter-part-mapping-unavailable");
      return {
        ...chapter,
        idx,
        partNumber: part[0]?.partNumber ?? 1,
        discNumber: part[0]?.discNumber ?? null,
      };
    });
    const compared = compareAudiobookChapterTitles(current.chapters, candidates);
    chapterReasons.push(...compared.reasonCodes);
    if (!chapterReasons.length) {
      chapters = compared.chapters;
      changes = compared.changes;
    }
  } else chapterReasons.push("exact-provider-timeline-unavailable");
  const narrator = metadata?.asin === input.asin ? metadata.narrator : null;
  // ABS exposes one narrator credit string. Preserve it exactly; do not split names or infer people.
  const cover = metadata?.asin === input.asin ? approvedAudibleCover(metadata.cover) : null;
  const coverChanged =
    cover !== null &&
    !artwork.rows.some((row) => row.field === "poster" && row.value === JSON.stringify(cover));
  const narratorChanged =
    narrator !== null && JSON.stringify(identity.narrators) !== JSON.stringify([narrator]);
  let previewToken: string | null = null,
    expiresAt: string | null = null;
  signal?.throwIfAborted();
  if (!reasonCodes.length && (narratorChanged || changes.length || coverChanged)) {
    for (const [token, receipt] of receipts)
      if (receipt.expires <= Date.now()) receipts.delete(token);
    while (receipts.size >= 16) receipts.delete(receipts.keys().next().value!);
    previewToken = randomUUID();
    const expires = Date.now() + 600000;
    expiresAt = new Date(expires).toISOString();
    receipts.set(previewToken, {
      db,
      editionId,
      input: { ...input },
      actor,
      expires,
      binding: initial.revision,
      source: source.materialRevision,
      chapterRevision: current.revision,
      identityRevision: identity.revision,
      chapters: changes.length ? chapters : null,
      narrator: narratorChanged ? narrator : null,
      cover: coverChanged ? cover : null,
      coverRevision: artwork.revision,
    });
  }
  return {
    editionId,
    representationId: input.representationId,
    asin: input.asin,
    status: previewToken
      ? ("ready" as const)
      : reasonCodes.length || chapterReasons.length
        ? ("needs_review" as const)
        : ("current" as const),
    previewToken,
    expiresAt,
    proposed:
      metadata?.asin === input.asin
        ? {
            title: metadata.title,
            subtitle: metadata.subtitle,
            narrator: metadata.narrator,
            coverAvailable: cover !== null,
            coverUrl: searchArtworkUrl(db, cover),
            chapters: metadata.chapters,
          }
        : null,
    chapterChanges: changes,
    narratorChanged,
    coverChanged,
    coverLocked: artwork.rows.some((row) => row.locked === 1),
    reasonCodes: [...new Set(reasonCodes)],
    chapterReasonCodes: [...new Set(chapterReasons)],
    expectedChapterRevision: current.revision,
    expectedIdentityRevision: identity.revision,
  };
}

export async function saveAudiobookAudibleMetadata(
  db: Db,
  editionId: string,
  input: {
    previewToken: string;
    applyNarrator: boolean;
    applyChapterTitles: boolean;
    applyCover?: boolean;
    replaceLockedCover?: boolean;
  },
  actor: string,
  roots: () => RegisteredRoot[],
  authorize: (db: Db) => Promise<void>
) {
  const receipt = receipts.get(input.previewToken);
  if (
    !receipt ||
    receipt.db !== db ||
    receipt.editionId !== editionId ||
    receipt.actor !== actor ||
    receipt.expires <= Date.now() ||
    (!input.applyNarrator && !input.applyChapterTitles && !input.applyCover) ||
    (input.applyNarrator && !receipt.narrator) ||
    (input.applyChapterTitles && !receipt.chapters) ||
    (input.applyCover && !receipt.cover)
  )
    changed();
  const prove = async (trx: Db) => {
    if (
      receipt.expires <= Date.now() ||
      (await binding(trx, editionId, receipt.input)).revision !== receipt.binding ||
      (
        await audiobookChapterSourceSnapshot(
          trx,
          editionId,
          receipt.input.representationId,
          roots(),
          true
        )
      ).materialRevision !== receipt.source
    )
      changed();
  };
  const result = await db.transaction().execute(async (trx) => {
    await authorize(trx);
    await prove(trx);
    if (
      (await getAudiobookChapterMetadata(trx, editionId)).revision !== receipt.chapterRevision ||
      (await getAudiobookEditionIdentityMetadata(trx, editionId)).revision !==
        receipt.identityRevision
    )
      changed();
    if (input.applyNarrator)
      await saveAudiobookEditionIdentityMetadata(
        trx,
        editionId,
        receipt.identityRevision,
        { narrators: [receipt.narrator!] },
        async (current) => {
          await authorize(current);
          await prove(current);
        }
      );
    if (input.applyChapterTitles)
      await saveAudiobookChapterMetadata(
        trx,
        editionId,
        receipt.chapterRevision,
        receipt.chapters!,
        authorize,
        prove,
        "api:reviewed-audible-titles"
      );
    const coverUrl = input.applyCover
      ? await saveAudiobookAudibleArtwork(
          trx,
          editionId,
          receipt.input.asin,
          receipt.cover!,
          receipt.coverRevision,
          input.replaceLockedCover === true,
          async (current) => {
            await authorize(current);
            await prove(current);
          },
          roots()
        )
      : null;
    await authorize(trx);
    await prove(trx);
    return {
      editionId,
      coverApplied: input.applyCover === true,
      coverUrl,
      narratorApplied: input.applyNarrator,
      chapterTitlesApplied: input.applyChapterTitles,
    };
  });
  receipts.delete(input.previewToken);
  return result;
}
