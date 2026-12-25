import { observeIntentFromRequest, observeIntentSchema, type ObserveIntent } from "@mediarr/contracts/requests/observe-intents";
import { t } from "../i18n/messages.js";
import { mutationScope } from "./mutation-intents.js";
import { createRequestId } from "./request-id.js";

export interface ObserveIntentOffer { id: string; scope: string; action: ObserveIntent }
const EMPTY: readonly ObserveIntentOffer[] = [];
let offers: readonly ObserveIntentOffer[] = EMPTY;
const listeners = new Set<() => void>();
export const observeIntentOffers = () => offers;
export const observeIntentServerOffers = () => EMPTY;
export function subscribeObserveIntentOffers(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
const emit = () => { for (const listener of listeners) listener(); };

/** Only a definite central Observe refusal offers a safe typed action. Nothing is saved or retried. */
export function offerRefusedObserveIntent(path: string, init: RequestInit | undefined) {
  const scope = mutationScope();
  if (!scope || typeof init?.body !== "string" || init.body.length > 1024) return;
  let body: unknown; try { body = JSON.parse(init.body); } catch { return; }
  const action = observeIntentFromRequest(path, (init.method ?? "GET").toUpperCase(), body);
  if (!action) return;
  const key = JSON.stringify(action);
  if (offers.some(offer => offer.scope === scope && JSON.stringify(offer.action) === key)) return;
  offers = [...offers.filter(offer => offer.scope === scope).slice(-7), { id: createRequestId(), scope, action }]; emit();
}
export function dismissObserveIntentOffer(id: string) { offers = offers.filter(offer => offer.id !== id); emit(); }

export interface SavedObserveIntent {
  id: string; revision: string; action: ObserveIntent; title: string | null; createdAt: string; updatedAt: string; expiresAt: string;
  state: "pending" | "unknown" | "succeeded" | "refused" | "outdated"; reason: string | null;
}
export function parseSavedObserveIntents(value: unknown): SavedObserveIntent[] {
  if (!value || typeof value !== "object" || !("intents" in value) || !Array.isArray(value.intents) || value.intents.length > 100) throw new Error(t("observeIntents.invalidResponse"));
  return value.intents.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error(t("observeIntents.invalidAction"));
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.revision !== "string" || typeof row.state !== "string" || !["pending", "unknown", "succeeded", "refused", "outdated"].includes(row.state) || (row.title !== null && typeof row.title !== "string") || (row.reason !== null && typeof row.reason !== "string") || ![row.createdAt, row.updatedAt, row.expiresAt].every(date => typeof date === "string" && Number.isFinite(Date.parse(date)))) throw new Error(t("observeIntents.invalidAction"));
    return { ...row, action: observeIntentSchema.parse(row.action) } as unknown as SavedObserveIntent;
  });
}
export function observeIntentTarget(action: ObserveIntent) {
  if (action.kind === "search-item") { const [kind, id] = action.resourceRef.split(":"); return kind === "episode" ? "/wanted" : `/${kind === "movie" ? "movie" : "series"}/${id}`; }
  return `/${action.kind === "movie-monitor" ? "movie" : "series"}/${action.id}`;
}


export type ObserveIntentOutcome = "acknowledged" | "unknown" | "refused" | "not-started";
export interface ObserveIntentReceipt<Row> { row: Row; outcome: ObserveIntentOutcome }

/** Stop on a refusal or uncertain response. Never replay a possibly applied action. */
export async function runObserveIntentBatch<Row extends { id: string }>(
  rows: readonly Row[],
  confirm: () => Promise<boolean>,
  execute: (row: Row) => Promise<string>,
): Promise<ObserveIntentReceipt<Row>[] | null> {
  if (!rows.length || !await confirm()) return null;
  let stopped = false;
  const receipt: ObserveIntentReceipt<Row>[] = [];
  for (const row of rows) {
    let outcome: ObserveIntentOutcome = "not-started";
    if (!stopped) {
      let state: string;
      try { state = await execute(row); } catch { state = "unknown"; }
      outcome = state === "succeeded" ? "acknowledged" : state === "refused" ? "refused" : "unknown";
      stopped = outcome !== "acknowledged";
    }
    receipt.push({ row, outcome });
  }
  return receipt;
}
