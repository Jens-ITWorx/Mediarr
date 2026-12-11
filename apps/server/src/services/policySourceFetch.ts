import { createHash } from "node:crypto";
import type { HttpRequester } from "@mediarr/networking";

/**
 * Fetch a policy source's definition document from the URL the operator configured (master TODO 79).
 * Accepted shapes: a `{ revision?, formats | trashFormats }` document; a JSON array of TRaSH custom
 * formats; a single TRaSH format object; or a JSON index — an array of format URLs on the same
 * origin (TRaSH-Guides publishes one JSON file per custom format). Nothing is applied here: the
 * result is the document the existing preview → sync flow reviews, with a content digest as the
 * revision when the source names none.
 */
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_INDEX_ENTRIES = 500;

export interface FetchedPolicyDocument {
  revision: string;
  formats?: unknown[];
  trashFormats?: unknown[];
  failed: { url: string; error: string }[];
}

async function getJson(http: HttpRequester, url: string): Promise<unknown> {
  const res = await http.request(url, {
    method: "GET",
    headers: { accept: "application/json" },
    timeoutMs: 20_000,
    maxResponseBytes: MAX_BYTES,
  });
  if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
  try {
    return JSON.parse(res.text()) as unknown;
  } catch {
    throw new Error("not JSON");
  }
}

const isFormat = (value: unknown) =>
  Boolean(value && typeof value === "object" && "trash_id" in (value as object));

export async function fetchPolicyDocument(
  http: HttpRequester,
  url: string
): Promise<FetchedPolicyDocument> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new Error("policy source must be an http(s) URL");
  const failed: FetchedPolicyDocument["failed"] = [];
  const body = await getJson(http, parsed.href);
  let revision: string | null = null;
  let formats: unknown[] | undefined;
  let trashFormats: unknown[] | undefined;
  if (Array.isArray(body) && body.every((entry) => typeof entry === "string")) {
    trashFormats = [];
    for (const entry of (body as string[]).slice(0, MAX_INDEX_ENTRIES)) {
      let target: URL;
      try {
        target = new URL(entry, parsed.href);
      } catch {
        failed.push({ url: entry.slice(0, 200), error: "invalid URL" });
        continue;
      }
      if (target.origin !== parsed.origin) {
        failed.push({ url: target.href.slice(0, 200), error: "outside the index's origin" });
        continue;
      }
      try {
        const format = await getJson(http, target.href);
        if (isFormat(format)) trashFormats.push(format);
        else failed.push({ url: target.href, error: "not a TRaSH custom format" });
      } catch (error) {
        failed.push({ url: target.href, error: (error as Error).message });
      }
    }
    if (body.length > MAX_INDEX_ENTRIES)
      failed.push({ url: parsed.href, error: `index truncated to ${MAX_INDEX_ENTRIES} entries` });
  } else if (Array.isArray(body)) {
    trashFormats = body;
  } else if (isFormat(body)) {
    trashFormats = [body];
  } else if (body && typeof body === "object") {
    const doc = body as { revision?: unknown; formats?: unknown; trashFormats?: unknown };
    if (typeof doc.revision === "string") revision = doc.revision.slice(0, 200);
    if (Array.isArray(doc.formats)) formats = doc.formats;
    if (Array.isArray(doc.trashFormats)) trashFormats = doc.trashFormats;
  }
  if (!formats && !trashFormats) throw new Error("the source returned no custom formats");
  const content = JSON.stringify(formats ?? trashFormats);
  return {
    revision:
      revision ?? `sha256:${createHash("sha256").update(content).digest("hex").slice(0, 16)}`,
    ...(formats ? { formats } : { trashFormats: trashFormats! }),
    failed,
  };
}
