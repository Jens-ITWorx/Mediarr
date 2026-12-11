import { AppError, ErrorCode, recoveryRehuntOutcomeSchema, type RecoveryRehuntOutcome } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { sql, type Db } from "@mediarr/database";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const parse = (raw: string | null): unknown => {
  if (!raw || raw.length > 1024 * 1024) return null;
  try { return JSON.parse(raw); } catch { return null; }
};
const notFound = () => new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);

/** Recognise the actual persisted handler DTOs, without copying any reason/title to the receipt. */
function handlerEvidence(type: string, raw: string | null, payload: Record<string, unknown>): { grabbed: boolean; noCandidates: boolean; suppressed: boolean } | null {
  const value = parse(raw);
  if (!record(value) || typeof value.grabbed !== "boolean" || "pendingUntil" in value || "deferredBy" in value) return null;
  if ("suppressed" in value) {
    if (value.grabbed !== false || !(value.suppressed === true || text(value.suppressed)) || "perSlot" in value) return null;
    if (type === "books.acquire" && "format" in value && value.format !== payload.format) return null;
    return { grabbed: false, noCandidates: false, suppressed: true };
  }
  if (type === "books.acquire") {
    if (!text(payload.format) || value.format !== payload.format || !(value.winnerTitle === null || text(value.winnerTitle)) || !(value.reason === null || typeof value.reason === "string")) return null;
    if (value.grabbed && (!text(value.winnerTitle) || value.reason !== null)) return null;
    return { grabbed: value.grabbed, noCandidates: !value.grabbed && value.winnerTitle === null && value.reason === "no acceptable candidate" && value.searchComplete === true, suppressed: false };
  }
  if (!Array.isArray(value.perSlot) || value.perSlot.length < 1 || value.perSlot.length > 1000) return null;
  if (payload.representationSlot != null && !text(payload.representationSlot)) return null;
  const slots = new Set<string>();
  let grabbed = false, noCandidates = true;
  for (const slot of value.perSlot) {
    if (!record(slot) || "pendingUntil" in slot || "deferredBy" in slot || !text(slot.slot) || slots.has(slot.slot) || typeof slot.grabbed !== "boolean" || !(slot.reason === null || typeof slot.reason === "string")) return null;
    slots.add(slot.slot);
    if (payload.representationSlot != null && slot.slot !== payload.representationSlot) return null;
    if (slot.grabbed && slot.reason !== null) return null;
    grabbed ||= slot.grabbed;
    noCandidates &&= slot.grabbed === false && slot.reason === "no acceptable candidate" && slot.searchComplete === true;
  }
  return grabbed === value.grabbed ? { grabbed, noCandidates, suppressed: false } : null;
}

export async function readRecoveryRehuntOutcome(
  db: Db, jobId: string, resourceRef: string,
  assertVisible: (correlationId: string) => Promise<void>
): Promise<RecoveryRehuntOutcome> {
  const initial = await db.selectFrom("jobs")
    .select(["id", "type", "payload", "resource_ref", "correlation_id"])
    .where("id", "=", jobId).executeTakeFirst();
  const initialPayload = initial ? parse(initial.payload) : null;
  const expectedType = resourceRef.startsWith("book-") ? "books.acquire" : "acquire.search";
  if (!initial || initial.type !== expectedType || !record(initialPayload) || initialPayload.resourceRef !== resourceRef ||
    (initial.resource_ref !== null && initial.resource_ref !== resourceRef)) throw notFound();
  await assertVisible(initial.correlation_id);
  // Status, handler result and all correlated facts MUST share one statement snapshot. The privacy
  // preflight can yield while a failed/succeeded job is retried; never reuse its old terminal state.
  const facts = await db.selectFrom("jobs as j")
    .select(["j.id", "j.type", "j.status", "j.payload", "j.resource_ref", "j.correlation_id", "j.result"])
    .select([
      sql<number>`(select count(*) from search_attempts where resource_ref = ${resourceRef} and correlation_id = j.correlation_id)`.as("attempts"),
      sql<number>`(select coalesce(sum(case when result_count >= 0 then result_count else 0 end), 0) from search_attempts where resource_ref = ${resourceRef} and correlation_id = j.correlation_id)`.as("results"),
      sql<number>`(select count(*) from search_attempts where resource_ref = ${resourceRef} and correlation_id = j.correlation_id and (outcome is null or outcome <> 'completed' or result_count is null or result_count < 0 or dispatched_count is null or dispatched_count <= 0 or skipped_count is null or skipped_count <> 0))`.as("invalidAttempts"),
      sql<number>`(select count(*) from grabs where resource_ref = ${resourceRef} and correlation_id = j.correlation_id)`.as("grabs"),
      sql<number>`(select count(*) from grabs where resource_ref = ${resourceRef} and correlation_id = j.correlation_id and status in ('sent','downloading','completed','imported') and external_client_job_id is not null and trim(external_client_job_id) <> '' and download_client_id is not null and trim(download_client_id) <> '')`.as("sent"),
      sql<number>`(select count(*) from events where resource_ref = ${resourceRef} and correlation_id = j.correlation_id and type = 'acquire.suppressed')`.as("suppressed"),
    ]).where("j.id", "=", jobId).executeTakeFirst();
  const payload = facts ? parse(facts.payload) : null;
  if (!facts || facts.type !== expectedType || !record(payload) || payload.resourceRef !== resourceRef ||
    (facts.resource_ref !== null && facts.resource_ref !== resourceRef) || facts.correlation_id !== initial.correlation_id) throw notFound();
  const attemptCount = Number(facts.attempts), resultCount = Number(facts.results), sentCount = Number(facts.sent);
  const coherentCounts = [attemptCount, resultCount, sentCount, Number(facts.grabs), Number(facts.invalidAttempts), Number(facts.suppressed)].every(count => Number.isSafeInteger(count) && count >= 0);
  const evidence = handlerEvidence(facts.type, facts.result, payload);
  let outcome: RecoveryRehuntOutcome["outcome"] = "unconfirmed";
  if (facts.status === "queued" || facts.status === "running") outcome = "pending";
  else if (facts.status === "succeeded" && text(facts.correlation_id) && coherentCounts && evidence) {
    if (evidence.grabbed && sentCount > 0) outcome = "sent";
    else if (!evidence.grabbed && Number(facts.grabs) === 0) {
      if (evidence.suppressed && Number(facts.suppressed) > 0) outcome = "suppressed";
      else if (!evidence.suppressed && evidence.noCandidates && attemptCount > 0 && resultCount === 0 && Number(facts.invalidAttempts) === 0) outcome = "no_results";
    }
  }
  await assertVisible(facts.correlation_id);
  return recoveryRehuntOutcomeSchema.parse({ jobId: facts.id, resourceRef, jobStatus: facts.status, outcome,
    sentCount, attemptCount, resultCount });
}
