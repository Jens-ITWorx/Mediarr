import { t } from "../i18n/messages.js";
import { verifiedMusicAddSchema, type VerifiedMusicAdd } from "@mediarr/contracts";
import { z } from "zod";

const idsSchema = z.array(z.string().uuid()).max(64);
export function parseVerifiedMusicAddList(value: unknown): VerifiedMusicAdd[] {
  const parsed = z
    .object({ requests: z.array(verifiedMusicAddSchema).max(50) })
    .strict()
    .safeParse(value);
  if (
    !parsed.success ||
    new Set(parsed.data.requests.map((request) => request.requestId)).size !==
      parsed.data.requests.length
  )
    throw new Error(t("residual.music_add_history_could_not_be_verified_bd5f3d"));
  return parsed.data.requests;
}
export function musicAddStorageKey(actorId: string): string {
  if (!z.string().uuid().safeParse(actorId).success) throw new Error(t("residual.invalid_account_identity_b5361f"));
  return `mediarr.music-add.v1.${actorId}`;
}

export function musicAddRequestIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = idsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? [...new Set(parsed.data)] : [];
  } catch {
    return [];
  }
}

export function musicAddRequestPath(id: string, action?: "cancel" | "resume"): string {
  if (!z.string().uuid().safeParse(id).success) throw new Error(t("residual.invalid_music_add_identity_5bbd5b"));
  return `/music/add-requests/${id}${action ? `/${action}` : ""}`;
}

export function parseVerifiedMusicAdd(value: unknown, id?: string): VerifiedMusicAdd {
  const parsed = verifiedMusicAddSchema.safeParse(value);
  if (!parsed.success || (id !== undefined && parsed.data.requestId !== id))
    throw new Error(t("verifiedMusicAddProgress.musicAddProgressCouldNot"));
  return parsed.data;
}
