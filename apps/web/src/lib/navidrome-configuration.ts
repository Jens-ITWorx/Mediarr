import { z } from "zod";
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  uuid = z.uuid();
const noControls = (value: string) => !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const path = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => noControls(value) && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value));
const mappingsSchema = z.array(z.object({ mediarrPath: path, serverPath: path }).strict()).max(32);
export type NavidromeDraft = {
  name: string;
  url: string;
  userId: string;
  clientName: string;
  playerId: string;
  authMode: "apiKey" | "password";
  apiKey: string;
  password: string;
  enabled: boolean;
  pathMappings: { mediarrPath: string; serverPath: string }[];
};
export type NavidromeConfigurationRow = {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  revision?: string;
  settings: Record<string, unknown>;
};
export function navidromeDraft(row?: NavidromeConfigurationRow): NavidromeDraft | null {
  if (!row)
    return {
      name: "Navidrome",
      url: "",
      userId: "",
      clientName: "",
      playerId: "",
      authMode: "apiKey",
      apiKey: "",
      password: "",
      enabled: true,
      pathMappings: [],
    };
  if (
    row.kind !== "navidrome" ||
    !uuid.safeParse(row.id).success ||
    !hash.safeParse(row.revision).success
  )
    return null;
  const settings = z
    .object({
      url: z.string(),
      userId: z.string(),
      clientName: z.string().optional(),
      playerId: z.string().optional(),
      authMode: z.enum(["apiKey", "password"]).optional(),
      pathMappings: mappingsSchema.optional(),
    })
    .safeParse(row.settings);
  if (!settings.success) return null;
  const value = settings.data;
  return {
    name: row.name,
    url: value.url,
    userId: value.userId,
    clientName: value.clientName ?? "",
    playerId: value.playerId ?? "",
    authMode: value.authMode ?? "apiKey",
    apiKey: "",
    password: "",
    enabled: row.enabled,
    pathMappings: value.pathMappings ?? [],
  };
}
export function buildNavidromeConfiguration(
  draft: NavidromeDraft,
  revision: string | null,
  credentials: { apiKey: boolean; password: boolean }
) {
  const name = draft.name.trim(),
    url = draft.url.trim(),
    userId = draft.userId.trim(),
    clientName = draft.clientName.trim(),
    playerId = draft.playerId.trim();
  if (
    !name ||
    name.length > 80 ||
    !noControls(name) ||
    !userId ||
    userId.length > 128 ||
    !noControls(userId) ||
    !clientName ||
    clientName.length > 128 ||
    !noControls(clientName) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(playerId) ||
    url.length > 8192 ||
    (revision !== null && !hash.safeParse(revision).success)
  )
    return null;
  try {
    const value = new URL(url);
    if (
      !/^https?:$/.test(value.protocol) ||
      value.username ||
      value.password ||
      value.search ||
      value.hash
    )
      return null;
  } catch {
    return null;
  }
  if (
    !["apiKey", "password"].includes(draft.authMode) ||
    !noControls(draft.apiKey) ||
    !noControls(draft.password) ||
    draft.apiKey.length > 8192 ||
    draft.password.length > 8192
  )
    return null;
  const key = draft.authMode,
    secret = draft[key];
  if (!secret && (revision === null || !credentials[key])) return null;
  const mappings = mappingsSchema.safeParse(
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
      clientName,
      playerId,
      authMode: draft.authMode,
      pathMappings: mappings.data,
      ...(secret ? { [key]: secret } : {}),
    },
    ...(revision !== null ? { expectedRevision: revision } : {}),
  };
}
export type NavidromeConfigurationPayload = NonNullable<
  ReturnType<typeof buildNavidromeConfiguration>
>;
