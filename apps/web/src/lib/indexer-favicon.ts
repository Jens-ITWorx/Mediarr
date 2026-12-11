import { z } from "zod";
const uuid = z.uuid();
export function indexerFaviconPath(id: string): string | null {
  return uuid.safeParse(id).success ? `/api/v1/indexers/${id}/favicon` : null;
}
export function indexerLetter(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "?";
}
export function normalizedIndexerWebsite(value: string): string | null {
  if (!value || value.length > 2048 || value !== value.trim()) return null;
  try {
    const url = new URL(value),
      host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port ||
      url.pathname !== "/" ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "[::1]" ||
      host === "[::]" ||
      /^(?:127|10|0)\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}
const website = z.object({
  websiteOrigin: z.string().max(2048).nullable(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.enum(["operator", "definition", "unknown"]),
});
export type IndexerWebsite = z.infer<typeof website>;
export function readIndexerWebsite(input: unknown): IndexerWebsite | null {
  const parsed = website.safeParse(input);
  return parsed.success &&
    ((parsed.data.source === "unknown") === (parsed.data.websiteOrigin === null)) &&
    (parsed.data.websiteOrigin === null ||
      normalizedIndexerWebsite(parsed.data.websiteOrigin) === parsed.data.websiteOrigin)
    ? parsed.data
    : null;
}

export function isIndexerWebsiteSaved(
  input: unknown,
  expectedRevision: string,
  origin: string | null
): input is IndexerWebsite {
  const value = readIndexerWebsite(input);
  return (
    value !== null &&
    value.revision !== expectedRevision &&
    (origin === null
      ? value.source !== "operator"
      : value.source === "operator" && value.websiteOrigin === origin)
  );
}
