import { z } from "zod";
import { validReadingItemId } from "./reading-progress.js";
export type ReadingServerKind = "komga" | "kavita";
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  uuid = z.uuid();
const path = z
  .string()
  .min(1)
  .max(8192)
  .refine(
    (value) => !/[\u0000-\u001f\u007f]/.test(value) && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value)
  );
const mapping = z.object({ mediarrPath: path, serverPath: path }).strict();
export type ReadingConfigurationDraft = {
  name: string;
  url: string;
  apiKey: string;
  userId: string;
  enabled: boolean;
  /** ask the server to rescan the library holding each imported book (off unless chosen) */
  refreshAfterImport: boolean;
  pathMappings: { mediarrPath: string; serverPath: string }[];
};
export type ReadingConfigurationRow = {
  id: string;
  kind: string;
  name: string;
  settings: Record<string, unknown>;
  enabled: boolean;
  revision?: string;
};
export function readerConfigurationDraft(
  kind: ReadingServerKind,
  row?: ReadingConfigurationRow
): ReadingConfigurationDraft | null {
  if (!row)
    return {
      name: kind === "komga" ? "Komga" : "Kavita",
      url: "",
      apiKey: "",
      userId: "",
      enabled: true,
      refreshAfterImport: false,
      pathMappings: [],
    };
  if (
    row.kind !== kind ||
    !uuid.safeParse(row.id).success ||
    !hash.safeParse(row.revision).success ||
    typeof row.settings.url !== "string" ||
    (row.settings.userId !== undefined && typeof row.settings.userId !== "string") ||
    (row.settings.refreshAfterImport !== undefined && typeof row.settings.refreshAfterImport !== "boolean")
  )
    return null;
  const mappings = z
    .array(mapping)
    .max(32)
    .safeParse(row.settings.pathMappings ?? []);
  if (!mappings.success) return null;
  return {
    name: row.name,
    url: row.settings.url,
    apiKey: "",
    userId: typeof row.settings.userId === "string" ? row.settings.userId : "",
    enabled: row.enabled,
    refreshAfterImport: row.settings.refreshAfterImport === true,
    pathMappings: mappings.data,
  };
}
export function buildReadingConfiguration(
  kind: ReadingServerKind,
  draft: ReadingConfigurationDraft,
  revision: string | null,
  credentialPresent: boolean
) {
  const name = draft.name.trim(),
    url = draft.url.trim(),
    userId = draft.userId.trim(),
    apiKey = draft.apiKey.trim();
  if (
    !name ||
    name.length > 80 ||
    url.length > 8192 ||
    apiKey.length > 8192 ||
    /[\u0000-\u001f\u007f]/.test(apiKey) ||
    (!apiKey && (revision === null || !credentialPresent)) ||
    (revision !== null && !hash.safeParse(revision).success) ||
    (userId && !validReadingItemId(kind, userId))
  )
    return null;
  try {
    const parsed = new URL(url);
    if (
      !/^https?:$/.test(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      return null;
  } catch {
    return null;
  }
  const mappings = z
    .array(mapping)
    .max(32)
    .safeParse(
      draft.pathMappings.map((value) => ({
        mediarrPath: value.mediarrPath.trim(),
        serverPath: value.serverPath.trim(),
      }))
    );
  if (
    !mappings.success ||
    new Set(mappings.data.map((value) => value.mediarrPath)).size !== mappings.data.length
  )
    return null;
  return {
    name,
    enabled: draft.enabled,
    settings: {
      url,
      userId,
      refreshAfterImport: draft.refreshAfterImport,
      pathMappings: mappings.data,
      ...(apiKey ? { apiKey } : {}),
    },
    ...(revision !== null ? { expectedRevision: revision } : {}),
  };
}
export type ReadingConfigurationPayload = NonNullable<ReturnType<typeof buildReadingConfiguration>>;
export function isReadingConfigurationAck(
  input: unknown,
  id: string | null
): input is { id?: string; ok?: true; revision: string } {
  return id === null
    ? z.object({ id: uuid, revision: hash }).safeParse(input).success
    : z.object({ ok: z.literal(true), revision: hash }).safeParse(input).success;
}
