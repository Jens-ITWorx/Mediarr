import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { keepableSources, missingItemHref, sourceLinkStatusKey, type LocalSourceLinksReview, type MissingSourceItem, type SourceLinkView } from "../lib/kept-sources.js";
import { useSourceReadiness } from "./CutoverReadiness.js";
import { Button, ExactTime, SectionLabel, TextInput } from "./ui/index.js";

const endpoint = "/migration/source-links";

/**
 * Kept sources (owner decision 2026-12-16): an applied donor app whose key Mediarr keeps, sealed,
 * so it repeats the reviewed import every six hours until takeover. Keys are write-only.
 */
export function KeptSources() {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const queryClient = useQueryClient();
  const readiness = useSourceReadiness();
  const links = useQuery({
    queryKey: ["source-links"],
    enabled: admin,
    queryFn: async ({ signal }) => (await api<{ links: SourceLinkView[] }>(endpoint, { signal })).links,
  });
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["source-links"] }),
    queryClient.invalidateQueries({ queryKey: ["migration-reports"] }),
  ]);
  const keep = useMutation({
    mutationFn: (body: { app: string; url: string; apiKey: string }) =>
      api<{ link: SourceLinkView }>(endpoint, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: refresh,
  });
  const toggle = useMutation({
    mutationFn: (link: SourceLinkView) =>
      api(`${endpoint}/${link.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !link.enabled }) }),
    onSuccess: refresh,
  });
  const forget = useMutation({
    mutationFn: (link: SourceLinkView) => api(`${endpoint}/${link.id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  // Keys a local administrator prepared on the server: only apps and addresses reach the browser.
  const local = useQuery({
    queryKey: ["source-links-local"],
    enabled: admin,
    queryFn: async ({ signal }) =>
      (await api<{ review: LocalSourceLinksReview | null }>(`${endpoint}/local`, { signal })).review,
  });
  const keepLocal = useMutation({
    mutationFn: (revision: string) =>
      api<{ links: SourceLinkView[] }>(`${endpoint}/local`, {
        method: "POST", body: JSON.stringify({ expectedRevision: revision, confirm: true }),
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["source-links-local"] }),
    onSuccess: refresh,
  });
  const sync = useMutation({
    mutationFn: (linkId?: string) =>
      api<{ jobId: string }>(`${endpoint}/sync`, { method: "POST", body: JSON.stringify(linkId ? { linkId } : {}) }),
  });
  if (!admin) return null;
  const kept = links.data ?? [];
  const offers = keepableSources(readiness.data ?? null, kept);
  const busy = keep.isPending || keepLocal.isPending || toggle.isPending || forget.isPending || sync.isPending;
  const error = keep.error ?? keepLocal.error ?? toggle.error ?? forget.error ?? sync.error ?? links.error;
  const prepared = local.data ?? null;

  return (
    <section id="kept-sources" aria-labelledby="kept-sources-title" className="mt-8 scroll-mt-6 space-y-3 text-ui">
      <SectionLabel><span id="kept-sources-title">{t("keptSources.title")}</span></SectionLabel>
      <p className="text-meta text-ink-3">{t("keptSources.hint")}</p>
      {prepared && (
        <div className="space-y-2 rounded-control border border-rule p-3">
          <p className="font-medium">{t("keptSources.localTitle", { count: prepared.links.length })}</p>
          <p className="text-meta text-ink-3">{t("keptSources.localHint")}</p>
          <ul className="text-meta">
            {prepared.links.map((link) => (
              <li key={`${link.app}|${link.location}`}>{link.app} <span className="break-all text-ink-3">{link.location}</span></li>
            ))}
          </ul>
          <Button variant="primary" disabled={busy} onClick={() => keepLocal.mutate(prepared.revision)}>
            {t("keptSources.localKeep")}
          </Button>
        </div>
      )}
      {kept.length > 0 && (
        <ul className="divide-y divide-rule border-y border-rule">
          {kept.map((link) => (
            <li key={link.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
              <div className="min-w-0">
                <p className="font-medium">{link.app} <span className="break-all text-ink-3">{link.location}</span></p>
                <p className="text-meta text-ink-3">
                  {t(sourceLinkStatusKey(link))}
                  {link.lastRunAt ? <> · <ExactTime at={link.lastRunAt}>{link.lastRunAt}</ExactTime></> : null}
                  {link.lastDetail ? ` · ${link.lastDetail}` : ""}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy || !link.enabled} onClick={() => sync.mutate(link.id)}>{t("keptSources.syncNow")}</Button>
                <Button disabled={busy} onClick={() => toggle.mutate(link)}>
                  {t(link.enabled ? "keptSources.pause" : "keptSources.resume")}
                </Button>
                <Button disabled={busy} onClick={() => forget.mutate(link)}>{t("keptSources.forget")}</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {kept.some((link) => link.enabled) && (
        <Button disabled={busy} onClick={() => sync.mutate(undefined)}>{t("keptSources.syncAll")}</Button>
      )}
      {sync.isSuccess && <p role="status" className="text-meta">{t("keptSources.syncQueued")}</p>}
      {offers.map((offer) => (
        <KeepForm key={`${offer.app}|${offer.location}`} app={offer.app} location={offer.location} busy={busy}
          onKeep={(apiKey) => keep.mutate({ app: offer.app, url: offer.location, apiKey })} />
      ))}
      {kept.length === 0 && offers.length === 0 && readiness.isSuccess && (
        <p className="text-meta text-ink-3">{t("keptSources.none")}</p>
      )}
      {error && <p role="alert" className="text-danger">{error.message}</p>}
      <MissingSourceItems />
    </section>
  );
}

/** Items a kept source no longer lists: never removed; keep them or stop monitoring them. */
function MissingSourceItems() {
  const queryClient = useQueryClient();
  const missing = useQuery({
    queryKey: ["source-items-missing"],
    queryFn: async ({ signal }) =>
      (await api<{ items: MissingSourceItem[] }>("/migration/source-items/missing", { signal })).items,
  });
  const review = useMutation({
    mutationFn: ({ item, decision }: { item: MissingSourceItem; decision: "keep" | "unmonitor" }) =>
      api("/migration/source-items/review", {
        method: "POST",
        body: JSON.stringify({ sourceApp: item.sourceApp, sourceLocation: item.sourceLocation, itemKey: item.itemKey, decision }),
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["source-items-missing"] }),
  });
  const items = missing.data ?? [];
  if (!items.length && !missing.error) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-ui font-medium">{t("keptSources.missingTitle", { count: items.length })}</h3>
      <p className="text-meta text-ink-3">{t("keptSources.missingHint")}</p>
      <ul className="divide-y divide-rule border-y border-rule">
        {items.map((item) => (
          <li key={`${item.sourceApp}|${item.sourceLocation}|${item.itemKey}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
            <div className="min-w-0">
              <a href={missingItemHref(item)} className="font-medium text-link underline">{item.title}</a>
              <p className="text-meta text-ink-3">
                {item.sourceApp} · <ExactTime at={item.missingSince}>{item.missingSince}</ExactTime>
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button disabled={review.isPending} onClick={() => review.mutate({ item, decision: "keep" })}>{t("keptSources.keepItem")}</Button>
              <Button disabled={review.isPending} onClick={() => review.mutate({ item, decision: "unmonitor" })}>{t("keptSources.unmonitorItem")}</Button>
            </div>
          </li>
        ))}
      </ul>
      {(missing.error ?? review.error) && <p role="alert" className="text-danger">{(missing.error ?? review.error)!.message}</p>}
    </div>
  );
}

function KeepForm({ app, location, busy, onKeep }: {
  app: string; location: string; busy: boolean; onKeep: (apiKey: string) => void;
}) {
  const [apiKey, setApiKey] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!apiKey.trim()) return;
    onKeep(apiKey.trim());
    setApiKey("");
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2 rounded-control border border-rule p-3">
      <label className="grid min-w-0 flex-1 gap-1">
        <span>{t("keptSources.keepLabel", { app, location })}</span>
        <TextInput type="password" autoComplete="off" value={apiKey} disabled={busy}
          onChange={(event) => setApiKey(event.currentTarget.value)} placeholder={t("keptSources.apiKey")} />
      </label>
      <Button type="submit" variant="primary" disabled={busy || !apiKey.trim()}>{t("keptSources.keep")}</Button>
    </form>
  );
}
