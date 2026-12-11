import { successDescriptor } from "@mediarr/contracts/success-messages";
import type { Db } from "@mediarr/database";
import { lockWriteAuthority } from "./writeAuthority.js";

/** Keep current authority stable through commit, including repeatable-read callers. */
export async function lockAudioWriteAuthority(db: Db, actorId: string, token: string | null) {
  return lockWriteAuthority(db, actorId, token, "Audio write", successDescriptor("successMessage.authority.audioDenied"));
}
