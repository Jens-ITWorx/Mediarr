import { t } from "../i18n/messages.js";
import { API_V1, apiErrorSchema, ErrorCode, sessionResponseSchema } from "@mediarr/contracts";
import { z } from "zod";
import {
  parseComicReadingListSnapshot,
  readComicReadingListState,
  type ComicReadingListSnapshot,
} from "./comic-reading-lists.js";

const acknowledgement = z.strictObject({
  id: z.string().uuid(),
  deleted: z.literal(true),
  previousRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
const endpoint = (id: string) => `/comics/reading-lists/${encodeURIComponent(id)}`;

export function comicRemovalActor(value: unknown): string {
  const actor = sessionResponseSchema.parse(value);
  if (
    actor.user.role !== "admin" ||
    actor.mfaEnrollmentRequired ||
    !Number.isFinite(Date.parse(actor.expiresAt)) ||
    Date.parse(actor.expiresAt) <= Date.now()
  )
    throw new Error(t("residual.current_administrator_access_is_required_4a7e52"));
  return JSON.stringify([
    actor.user.id,
    actor.user.role,
    actor.expiresAt,
    actor.mfaVerifiedAt,
    actor.stepUpExpiresAt,
    actor.mfaPolicy,
    actor.mfaRequired,
  ]);
}

/** A new review is read-only and never repeats an unconfirmed destructive request. */
export async function reviewRetainedComicList(
  id: string,
  actor: string,
  assertCurrent: () => void
) {
  await freshAuthority(actor, assertCurrent);
  const current = parseComicReadingListSnapshot(
    await readComicReadingListState(`${endpoint(id)}/metadata`)
  );
  assertCurrent();
  if (current.id !== id || current.archivedAt === null)
    throw new Error(t("residual.the_archived_list_is_no_longer_available_for_this_re_edb53d"));
  await freshAuthority(actor, assertCurrent);
  return current;
}

async function freshAuthority(actor: string, assertCurrent: () => void) {
  assertCurrent();
  const current = comicRemovalActor(await readComicReadingListState("/auth/session"));
  assertCurrent();
  if (current !== actor) throw new Error(t("residual.the_session_changed_review_the_current_list_again_092274"));
  const mode = z
    .object({ observe: z.literal(false) })
    .parse(await readComicReadingListState("/operations/observe"));
  assertCurrent();
  return mode;
}

/** Read-only reconciliation after an unknown response; never retries a destructive request. */
export async function confirmComicListAbsent(id: string, actor: string, assertCurrent: () => void) {
  await freshAuthority(actor, assertCurrent);
  const result = await fetch(`${API_V1}${endpoint(id)}/metadata`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  assertCurrent();
  if (result.status !== 404)
    throw new Error(t("residual.removal_is_not_confirmed_refresh_the_list_index_befo_51d1f1"));
  const missing = apiErrorSchema.parse(await result.json());
  if (missing.code !== ErrorCode.NOT_FOUND || missing.message.startsWith("Route "))
    throw new Error(t("residual.the_current_list_endpoint_could_not_confirm_removal_a977b1"));
  await freshAuthority(actor, assertCurrent);
}

export async function removeReviewedComicList(
  before: ComicReadingListSnapshot,
  confirmationName: string,
  actor: string,
  assertCurrent: () => void,
  onSent: () => void
) {
  if (before.archivedAt === null || confirmationName !== before.name)
    throw new Error(t("residual.enter_the_exact_archived_reading_list_name_62f2be"));
  await freshAuthority(actor, assertCurrent);
  const current = parseComicReadingListSnapshot(
    await readComicReadingListState(`${endpoint(before.id)}/metadata`)
  );
  assertCurrent();
  if (JSON.stringify(current) !== JSON.stringify(parseComicReadingListSnapshot(before)))
    throw new Error(t("residual.the_archived_list_changed_refresh_and_review_again_f1ab80"));
  onSent();
  const result = await fetch(`${API_V1}${endpoint(before.id)}`, {
    method: "DELETE",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: before.revision, confirmationName }),
  });
  assertCurrent();
  if (result.status !== 200)
    throw new Error(t("residual.removal_was_not_acknowledged_http_value0_757e56", { value0: result.status }));
  const ack = acknowledgement.parse(await result.json());
  assertCurrent();
  if (ack.id !== before.id || ack.previousRevision !== before.revision)
    throw new Error(t("residual.removal_acknowledgement_does_not_match_the_reviewed__4c1cf3"));
  await confirmComicListAbsent(before.id, actor, assertCurrent);
}
