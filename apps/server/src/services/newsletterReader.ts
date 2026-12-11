import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import { fetchFeed } from "@mediarr/podcasts";
import {
  parsePeriodicalFeed,
  newsletterReaderBlocks,
  NEWSLETTER_READER_LIMITS,
  type NewsletterBlock,
} from "@mediarr/periodicals";
import type { HttpRequester } from "@mediarr/networking";
import { podcastArtworkUrl } from "../routes/artwork.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function current(db: Db, publicationId: string, issueId: string) {
  const row = await db
    .selectFrom("periodical_issues as i")
    .innerJoin("periodical_publications as p", "p.identity_id", "i.publication_identity_id")
    .select([
      "i.identity_id",
      "i.publication_identity_id",
      "i.guid",
      "i.title",
      "i.published_at",
      "i.updated_at",
      "p.feed_url",
      "p.updated_at as publicationUpdatedAt",
    ])
    .where("i.identity_id", "=", issueId)
    .where("p.identity_id", "=", publicationId)
    .where(
      sql<boolean>`length(i.guid) <= 2048 and length(i.title) <= 4096 and length(p.feed_url) <= 8192`
    )
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, "Publication issue is unavailable", 404);
  return { ...row, revision: digest(row) };
}
export async function readNewsletterIssue(
  db: Db,
  publicationId: string,
  issueId: string,
  http: HttpRequester,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const initial = await current(db, publicationId, issueId);
  let fetched: Awaited<ReturnType<typeof fetchFeed>>;
  try {
    fetched = await fetchFeed(http, initial.feed_url, { ...(signal ? { signal } : {}) });
  } catch {
    signal?.throwIfAborted();
    throw new AppError(
      ErrorCode.CONFLICT,
      "The subscribed reading feed is currently unavailable",
      409
    );
  }
  signal?.throwIfAborted();
  let result: { blocks: NewsletterBlock[]; truncated: boolean; images: number } = {
    blocks: [],
    truncated: false,
    images: 0,
  };
  let source: "rss-content" | "rss-description" | "atom-content" | "atom-summary" | null = null;
  let reasonCode: string | null = null;
  try {
    if (Buffer.byteLength(fetched.xml) > 2097152) throw new Error();
    const feed = parsePeriodicalFeed(fetched.xml, { includeReadingContent: true });
    const matches = feed.items.filter((item) => item.guid === initial.guid);
    if (matches.length !== 1)
      reasonCode = matches.length ? "ambiguous-feed-issue" : "issue-not-in-current-feed";
    else {
      const item = matches[0]!;
      if (!item.readingContent) reasonCode = item.readingUnavailable ?? "content-unavailable";
      else {
        source = item.readingContent.source;
        result = newsletterReaderBlocks(item.readingContent, fetched.finalUrl);
        if (!result.blocks.length) reasonCode = "content-unavailable";
      }
    }
  } catch {
    reasonCode = "unsupported-feed";
  }
  if ((await current(db, publicationId, issueId)).revision !== initial.revision)
    throw new AppError(
      ErrorCode.CONFLICT,
      "Publication or issue changed while reading. Refresh and try again.",
      409
    );
  signal?.throwIfAborted();
  const blocks: NewsletterBlock[] = [];
  for (const block of result.blocks) {
    if (block.kind !== "image") blocks.push(block);
    else {
      const src = podcastArtworkUrl(db, block.src);
      if (src) blocks.push({ ...block, src });
    }
  }

  const imagesOmitted = result.images - blocks.filter((block) => block.kind === "image").length;
  if (!reasonCode && !blocks.length) reasonCode = "content-unavailable";
  return {
    publicationId,
    issueId,
    title: initial.title,
    publishedAt: initial.published_at,
    status: reasonCode
      ? ("unavailable" as const)
      : result.truncated
        ? ("incomplete" as const)
        : ("ready" as const),
    source,
    reasonCode,
    blocks,
    imagesOmitted,
    truncated: result.truncated,
    limits: { feedBytes: 2097152, ...NEWSLETTER_READER_LIMITS },
  };
}
