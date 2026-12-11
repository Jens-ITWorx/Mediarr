import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { mutationScope } from "../lib/mutation-intents.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { dismissObserveIntentOffer, observeIntentOffers, observeIntentServerOffers, subscribeObserveIntentOffers, parseSavedObserveIntents, observeIntentTarget, type SavedObserveIntent } from "../lib/observe-intents.js";
import { confirmAction } from "./ConfirmHost.js";
import { ChoiceInput, Button, ExactTime, QueryErrorState, SectionLabel } from "./ui/index.js";
import type { ObserveIntent } from "@mediarr/contracts/requests/observe-intents";

/** A disabled ordinary action gets a separate, explicitly inert alternative in Observe. */
export function RememberObserveAction({ action }: { action: ObserveIntent }) {
  const session = useSession(), observe = useObserveMode(), qc = useQueryClient();
  const save = useMutation({ mutationFn: () => api("/observe-intents", { method: "POST", body: JSON.stringify({ action }) }), onSuccess: () => void qc.invalidateQueries({ queryKey: ["observe-intents"] }) });
  if (session.data?.user.role !== "admin" || !observe.known || !observe.observing) return null;
  return <span className="inline-flex flex-wrap items-center gap-2">
    <Button disabled={save.isPending} onClick={() => save.mutate()}>{t("observeIntents.remember")} · {t(`observeIntents.kind.${action.kind}`)}{action.kind !== "search-item" ? ` · ${t(action.monitored ? "observeIntents.monitorOn" : "observeIntents.monitorOff")}` : ""}</Button>
    {save.isSuccess && <Link to="/operations" hash="observe-intents" className="text-meta text-link underline">{t("observeIntents.saved")}</Link>}
    {save.isError && <span role="alert" className="text-meta text-danger">{save.error.message}</span>}
  </span>;
}

export function ObserveIntentOffer() {
  const session = useSession(), qc = useQueryClient();
  const offers = useSyncExternalStore(subscribeObserveIntentOffers, observeIntentOffers, observeIntentServerOffers);
  const [message, setMessage] = useState<{ actor: string; text: string } | null>(null);
  const actor = session.data?.user.id ?? null, admin = session.data?.user.role === "admin";
  const save = useMutation({
    mutationFn: async (offer: (typeof offers)[number]) => {
      if (!actor || offer.scope !== mutationScope()) throw new Error(t("mutationIntent.scopeChanged"));
      await api("/observe-intents", { method: "POST", body: JSON.stringify({ action: offer.action }) });
      return { offer, actor };
    },
    onSuccess: result => { dismissObserveIntentOffer(result.offer.id); setMessage({ actor: result.actor, text: t("observeIntents.saved") }); void qc.invalidateQueries({ queryKey: ["observe-intents"] }); },
    onError: error => { if (actor) setMessage({ actor, text: error.message }); },
  });
  if (!admin || !actor) return null;
  const visible = offers.filter(offer => offer.scope === mutationScope());
  if (!visible.length && message?.actor !== actor) return null;
  return <section aria-label={t("observeIntents.title")} className="mb-3 space-y-2 rounded-panel border border-info/40 bg-info/10 p-3 text-meta">
    {visible.map(offer => <div key={offer.id} className="flex flex-wrap items-center gap-2">
      <span>{t("observeIntents.offer")} {t(`observeIntents.kind.${offer.action.kind}`)}</span>
      <Button disabled={save.isPending} onClick={() => save.mutate(offer)}>{t("observeIntents.remember")}</Button>
      <Button disabled={save.isPending} onClick={() => dismissObserveIntentOffer(offer.id)}>{t("observeIntents.dismiss")}</Button>
    </div>)}
    {message?.actor === actor && <p role="status">{message.text}</p>}
    <Link to="/operations" hash="observe-intents" className="text-link underline">{t("observeIntents.reviewList")}</Link>
  </section>;
}

export function ObserveIntentList() {
  const session = useSession(), observe = useObserveMode(), qc = useQueryClient();
  const actor = session.data?.user.id ?? null, admin = session.data?.user.role === "admin";
  const [selected, setSelected] = useState<Set<string>>(new Set()), [message, setMessage] = useState<string | null>(null);
  useEffect(() => { setSelected(new Set()); setMessage(null); }, [actor, admin]);
  const list = useQuery({ queryKey: ["observe-intents", actor, admin], enabled: admin && actor !== null, queryFn: async ({ signal }) => parseSavedObserveIntents(await api("/observe-intents", { signal })) });
  const apply = useMutation({
    mutationFn: async (rows: SavedObserveIntent[]) => {
      if (!observe.mutationsAllowed || !rows.length) return;
      if (!(await confirmAction(t("observeIntents.confirmQuestion", { count: rows.length }), { confirmLabel: t(rows.length > 1 ? "observeIntents.confirmBulk" : "observeIntents.confirmOne") }))) return;
      for (const row of rows) {
        const result = await api<{ state: string }>(`/observe-intents/${row.id}/confirm`, { method: "POST", body: JSON.stringify({ expectedRevision: row.revision, confirmed: true }) });
        if (result.state !== "succeeded") { setMessage(t("observeIntents.partial")); break; }
      }
    },
    onError: error => setMessage(error.message),
    onSettled: () => { setSelected(new Set()); void qc.invalidateQueries({ queryKey: ["observe-intents"] }); void qc.invalidateQueries({ queryKey: ["movies"] }); void qc.invalidateQueries({ queryKey: ["series"] }); },
  });
  const discard = useMutation({ mutationFn: (row: SavedObserveIntent) => api(`/observe-intents/${row.id}`, { method: "DELETE", body: JSON.stringify({ expectedRevision: row.revision, confirmed: true }) }), onError: error => setMessage(error.message), onSettled: () => void qc.invalidateQueries({ queryKey: ["observe-intents"] }) });
  if (!admin || !actor) return null;
  const rows = list.isError ? [] : list.data ?? [], chosen = rows.filter(row => row.state === "pending" && selected.has(row.id)), busy = apply.isPending || discard.isPending;
  return <section id="observe-intents" aria-labelledby="observe-intents-title" className="mt-8 scroll-mt-6 space-y-3">
    <SectionLabel><span id="observe-intents-title">{t("observeIntents.title")}</span></SectionLabel>
    <p className="text-meta text-ink-3">{t("observeIntents.hint")}</p>
    <p className="text-meta text-ink-3">{t("observeIntents.noAutomatic")}</p>
    {list.isError && <QueryErrorState error={list.error} onRetry={() => void list.refetch()} />}
    {rows.length === 0 && list.isSuccess && <p className="text-meta text-ink-3">{t("observeIntents.choose")}</p>}
    {chosen.length > 0 && <Button variant="primary" disabled={busy || !observe.mutationsAllowed} onClick={() => apply.mutate(chosen)}>{t("observeIntents.confirmBulk")} ({chosen.length})</Button>}
    <ul className="grid gap-2">{rows.map(row => <li key={row.id} className="space-y-2 rounded-panel border border-rule bg-raised p-3">
      <p className="text-ui font-medium">{row.title ?? t(`observeIntents.kind.${row.action.kind}`)}</p>
      <p className="text-meta text-ink-3">{t(`observeIntents.kind.${row.action.kind}`)}{row.action.kind !== "search-item" ? ` · ${row.action.monitored ? t("observeIntents.monitorOn") : t("observeIntents.monitorOff")}` : ""} · {t(`observeIntents.state.${row.state}`)}</p>
      <p className="text-meta text-ink-3"><ExactTime at={row.createdAt}>{row.createdAt}</ExactTime></p>
      <div className="flex flex-wrap items-center gap-2">
        {row.state === "pending" && <><label className="flex items-center gap-2 text-meta"><ChoiceInput type="checkbox" checked={selected.has(row.id)} disabled={busy} onChange={event => setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(row.id); else next.delete(row.id); return next; })} />{t("observeIntents.select")}</label>
          <Button variant="primary" disabled={busy || !observe.mutationsAllowed} onClick={() => apply.mutate([row])}>{t("observeIntents.confirmOne")}</Button></>}
        <a href={observeIntentTarget(row.action)} className="text-meta text-link underline">{t("observeIntents.openTarget")}</a>
        <Button disabled={busy} onClick={() => discard.mutate(row)}>{t("observeIntents.discard")}</Button>
      </div>
    </li>)}</ul>
    {message && <p role="status" className="text-meta text-warning">{message}</p>}
  </section>;
}
