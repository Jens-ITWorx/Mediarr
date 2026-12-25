import { IndexerRequestError } from "./types.js";

/** Both parsers force item arrays. An empty XML element becomes the empty string. */
export function feedItems<T>(channel: { item?: T[] } | string | undefined): T[] {
  if (channel === "") return [];
  if (!channel || typeof channel !== "object" || Array.isArray(channel)) {
    throw new IndexerRequestError({ kind: "malformed", message: "expected a single RSS channel" });
  }
  return channel.item ?? [];
}
