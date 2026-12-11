import { z } from "zod";
const bytes = z.number().int().nonnegative().safe().nullable();
const schema = z.discriminatedUnion("supported", [z.object({ supported: z.literal(false) }).strict(), z.object({
  supported: z.literal(true), enabled: z.boolean(), downloadBytesPerSecond: bytes, uploadBytesPerSecond: bytes,
  observedAt: z.iso.datetime(), expiresAt: z.iso.datetime(), previewToken: z.uuid(),
}).strict()]);
export function readClientSpeedMode(value: unknown, now = Date.now()) {
  const parsed = schema.safeParse(value); if (!parsed.success) return null;
  const view = parsed.data;
  if (!view.supported) return view;
  const observed = Date.parse(view.observedAt), expires = Date.parse(view.expiresAt);
  return observed <= now + 5000 && now - observed <= 65_000 && expires > now && expires - observed > 0 && expires - observed <= 65_000 && expires <= now + 65_000 ? view : null;
}
export function clientSpeedModePayload(token: string | null, enabled: boolean, expiresAt: string | null, now = Date.now()) {
  return token && z.uuid().safeParse(token).success && expiresAt && Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) > now ? { previewToken: token, enabled } : null;
}
