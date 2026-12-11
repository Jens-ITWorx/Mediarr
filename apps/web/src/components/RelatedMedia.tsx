import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import { Link } from "@tanstack/react-router";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { confirmDestructive } from "./ConfirmHost.js";

import { parseRelatedMedia, parseRelatedCandidates, parseRelationSuggestions, type RelationSuggestion } from "../lib/related-media.js";
import { offerRelatedMediaLink, RELATED_MEDIA_LINK_EVENT, relatedMediaVisible } from "../lib/related-media-visibility.js";

// [value, label, stored kind, this item is the link's source]: the inverse wordings store the link
// from the chosen item to this one, so "Soundtrack of: <movie>" on an album stores movie → album.
const KINDS = () => [
  ["soundtrack", t("residual.has_soundtrack_9c6b05"), "soundtrack", true],
  ["soundtrack-of", t("residual.is_the_soundtrack_of_75d29d"), "soundtrack", false],
  ["adaptation", t("residual.adapted_as_080888"), "adaptation", true],
  ["adaptation-of", t("residual.is_an_adaptation_of_2c8320"), "adaptation", false],
  ["sequel", t("residual.has_sequel_9e584c"), "sequel", true],
  ["sequel-to", t("residual.is_a_sequel_to_5a3dc2"), "sequel", false],
  ["companion", t("residual.companion_1dadb3"), "companion", true],
  ["related", t("residual.related_45ca56"), "related", true],
  ["music-video", t("residual.has_music_video_1f05bb"), "music-video", true],
  ["music-video-of", t("residual.is_the_music_video_of_75d2d1"), "music-video", false],
  ["live-performance", t("residual.has_live_performance_69b2d0"), "live-performance", true],
  ["live-performance-of", t("residual.is_a_live_performance_of_bb7b8f"), "live-performance", false],
] as const;

/**
 * Related media (master TODO 356): curated links to items in other domains (soundtracks,
 * adaptations, companions). Links are metadata; adding or removing one changes nothing else.
 */
export function RelatedMedia({ resourceRef, count }: { resourceRef: string; count?: number | undefined }) {
  const session = useSession();
  // FS024: with no links the section waits until "Link related media" is chosen in the More menu
  const [requested, setRequested] = useState(false);
  useEffect(() => {
    const onRequest = (event: Event) => {
      if ((event as CustomEvent<unknown>).detail === resourceRef) setRequested(true);
    };
    window.addEventListener(RELATED_MEDIA_LINK_EVENT, onRequest);
    return () => window.removeEventListener(RELATED_MEDIA_LINK_EVENT, onRequest);
  }, [resourceRef]);
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || !relatedMediaVisible(count, requested)) return null;
  return <ScopedRelatedMedia key={JSON.stringify([resourceRef, ...scope, session.data?.user.role])} resourceRef={resourceRef} scope={scope} openOnMount={requested} />;
}

/** FS024: the More-menu entry that reveals and opens the hidden Related media section. */
export function RelatedMediaLinkAction({ resourceRef, count }: { resourceRef: string; count?: number | undefined }) {
  const session = useSession();
  if (!offerRelatedMediaLink(count, session.data?.user.role === "admin")) return null;
  return (
    <Button
      variant="secondary"
      onClick={() => window.dispatchEvent(new CustomEvent(RELATED_MEDIA_LINK_EVENT, { detail: resourceRef }))}
    >
      {t("fs024.linkRelated")}
    </Button>
  );
}

function ScopedRelatedMedia({ resourceRef, scope, openOnMount = false }: { resourceRef: string; scope: readonly [string, boolean]; openOnMount?: boolean }) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!openOnMount || !detailsRef.current) return;
    detailsRef.current.open = true;
    detailsRef.current.scrollIntoView({ block: "nearest" });
  }, [openOnMount]);
  const qc = useQueryClient();
  const session = useSession();
  const canEdit = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: canEdit });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<ReturnType<typeof KINDS>[number][0]>("soundtrack");
  const needle = useDebouncedValue(query.trim(), 300);
  const key = ["relations", resourceRef, ...scope];
  // Loaded only when opened, like the why-panel: a detail page makes no extra request by default.
  const [open, setOpen] = useState(false);
  const relations = useQuery({
    queryKey: key,
    enabled: open,
    retry: false,
    queryFn: async ({ signal }) => {
      return parseRelatedMedia(await api<unknown>(`/relations?ref=${encodeURIComponent(resourceRef)}`, { signal }));
    },
  });
  const candidates = useQuery({
    queryKey: ["relation-candidates", resourceRef, needle, ...scope],
    retry: false,
    enabled: open && canEdit && needle.length >= 2,
    queryFn: async ({ signal }) => {
      return parseRelatedCandidates(await api<unknown>(`/relations/candidates?q=${encodeURIComponent(needle)}`, { signal }));
    },
  });
  // SN105: suggestions are read only when asked for, and stored only when one is confirmed
  const [suggest, setSuggest] = useState(false);
  const suggestions = useQuery({
    queryKey: ["relation-suggestions", resourceRef, ...scope],
    retry: false,
    enabled: open && canEdit && suggest,
    queryFn: async ({ signal }) =>
      parseRelationSuggestions(await api<unknown>(`/relations/suggestions?ref=${encodeURIComponent(resourceRef)}`, { signal }), resourceRef),
  });
  const confirmSuggestion = useMutation({
    mutationFn: async (suggestion: RelationSuggestion) => {
      if (!current()) throw new Error(t("relatedMedia.invalidResponse"));
      requireLibraryBatchAuthority(qc, scope, true);
      if (!suggestions.isSuccess || !suggestions.data.includes(suggestion)) throw new Error(t("relatedMedia.invalidResponse"));
      const response = await api<{ id: string }>("/relations", {
        method: "POST",
        body: JSON.stringify({ fromRef: suggestion.fromRef, toRef: suggestion.toRef, kind: suggestion.kind }),
      });
      if (typeof response?.id !== "string" || !response.id.trim()) throw new Error(t("relatedMedia.invalidResponse"));
      return response;
    },
    onSettled: () => {
      if (!current()) return;
      void qc.invalidateQueries({ queryKey: ["relation-suggestions", resourceRef, ...scope] });
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const refresh = () => current() ? qc.invalidateQueries({ queryKey: key }) : Promise.resolve();
  const add = useMutation({
    mutationFn: async (otherRef: string) => {
      if (!current()) throw new Error(t("relatedMedia.invalidResponse"));
      requireLibraryBatchAuthority(qc, scope, true);
      if (!relations.isSuccess || !candidates.isSuccess || needle !== query.trim() || !candidates.data.candidates.some(item => item.ref === otherRef))
        throw new Error(t("relatedMedia.invalidResponse"));
      const choice = KINDS().find((entry) => entry[0] === kind)!;
      const [fromRef, toRef] = choice[3] ? [resourceRef, otherRef] : [otherRef, resourceRef];
      const response = await api<{ id: string }>("/relations", {
        method: "POST",
        body: JSON.stringify({ fromRef, toRef, kind: choice[2] }),
      });
      if (typeof response?.id !== "string" || !response.id.trim()) throw new Error(t("relatedMedia.invalidResponse"));
      return response;
    },
    onSuccess: () => {
      if (!current()) return;
      setQuery("");
      return refresh();
    },
    onError: () => { void refresh(); },
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      if (!current()) throw new Error(t("relatedMedia.invalidResponse"));
      requireLibraryBatchAuthority(qc, scope, true);
      if (!relations.isSuccess || !relations.data.relations.some(item => item.id === id)) throw new Error(t("relatedMedia.invalidResponse"));
      const result = await api<{ deleted: boolean }>(`/relations/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (result?.deleted !== true) throw new Error(t("relatedMedia.invalidResponse"));
      return result;
    },
    onSuccess: refresh,
    onError: () => { void refresh(); },
  });
  const list = relations.isSuccess ? relations.data.relations : [];
  const busy = add.isPending || remove.isPending;
  const candidateList = candidates.isSuccess && needle === query.trim() ? candidates.data.candidates.filter(item => item.ref !== resourceRef) : [];
  return (
    <details
      ref={detailsRef}
      className="mt-6 border-t border-rule pt-3 text-ui"
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink md:min-h-0">{relations.isSuccess && list.length === 0 && canEdit ? t("relatedMedia.addRelatedMedia") : t("relatedMedia.relatedMedia")}</summary>
      {relations.isPending && open && <p role="status">{t("relatedMedia.loadingLinks")}</p>}
      {relations.isSuccess && list.length === 0 && (
        <p className="text-ink-3">{t("relatedMedia.noLinkedSoundtracksAdaptationsOr")}</p>
      )}
      {/* SN108: everything linked, across media and over several steps, on one page */}
      {relations.isSuccess && list.length > 0 && (
        <p className="mt-1">
          <Link to="/franchise" search={{ ref: resourceRef }} className="text-accent underline">{t("franchise.open")}</Link>
        </p>
      )}
      {relations.isError && (
        <p role="alert" className="text-danger">
          {relations.error.message}
          <Button variant="ghost" onClick={() => void relations.refetch()}>{t("common.retry")}</Button>
        </p>
      )}
      {list.length > 0 && (
        <ul className="mt-1 space-y-1">
          {list.map((relation) => (
            <li key={relation.id} className="flex flex-wrap items-center gap-2">
              <span className="text-ink-3">{relation.label}:</span>
              {relation.item.route ? (
                <a href={relation.item.route} className="text-accent underline">
                  {relation.item.title}
                </a>
              ) : (
                <span>{relation.item.title}</span>
              )}
              <span className="text-meta text-ink-3">{relation.item.domain}</span>
              {canEdit && (
                <Button
                  variant="ghost"
                  aria-label={t("relatedMedia.removeLinkTo", { title: relation.item.title })}
                  disabled={busy || !observe.mutationsAllowed || !relations.isSuccess}
                  onClick={async () => {
                    if ((await confirmDestructive(t("relatedMedia.removeTheLinkToNeither", { title: relation.item.title }))))
                      if (current()) remove.mutate(relation.id);
                  }}
                >{t("relatedMedia.remove")}</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <fieldset disabled={busy || !observe.mutationsAllowed || !relations.isSuccess} className="contents">
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="flex flex-col text-meta text-ink-3">{t("relatedMedia.linkType")}<select
              value={kind}
              onChange={(event) => setKind(event.target.value as typeof kind)}
              className="min-h-11 rounded-control border border-rule bg-canvas px-2 text-ui text-ink md:min-h-8"
            >
              {KINDS().map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col text-meta text-ink-3">{t("relatedMedia.findAnItemInThe")}<input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("relatedMedia.title")}
              className="min-h-11 w-56 rounded-control border border-rule bg-canvas px-2 text-ui text-ink md:min-h-8"
            />
          </label>
        </div>
        </fieldset>
      )}
      {canEdit && query.trim().length >= 2 && (
        <ul className="mt-1 space-y-1" aria-label={t("relatedMedia.matchingItems")}>
          {candidateList.map((candidate) => (
              <li key={candidate.ref}>
                <Button
                  variant="ghost"
                  disabled={busy || !observe.mutationsAllowed || !relations.isSuccess}
                  onClick={() => add.mutate(candidate.ref)}
                >{t("relatedMedia.link", { toLowerCase: candidate.domain.toLowerCase(), title: candidate.title })}</Button>
              </li>
            ))}
          {candidates.isSuccess && needle === query.trim() && candidateList.length === 0 && (
            <li className="text-ink-3">{t("relatedMedia.noMatchingItem")}</li>
          )}
        </ul>
      )}
      {canEdit && needle.length >= 2 && candidates.isError && <p role="alert" className="text-danger">{t("relatedMedia.searchFailed")} <Button variant="ghost" onClick={() => void candidates.refetch()}>{t("common.retry")}</Button></p>}
      {canEdit && relations.isSuccess && (
        <section className="mt-3" aria-label={t("relationSuggest.region")}>
          {!suggest ? (
            <Button variant="secondary" onClick={() => setSuggest(true)}>{t("relationSuggest.show")}</Button>
          ) : (
            <>
              <p className="text-meta text-ink-3">{t("relationSuggest.hint")}</p>
              {suggestions.isPending && <p role="status" className="text-meta text-ink-3">{t("relationSuggest.loading")}</p>}
              {suggestions.isError && (
                <p role="alert" className="text-danger">
                  {suggestions.error.message} <Button variant="ghost" onClick={() => void suggestions.refetch()}>{t("common.retry")}</Button>
                </p>
              )}
              {suggestions.isSuccess && suggestions.data.length === 0 && <p className="text-meta text-ink-3">{t("relationSuggest.none")}</p>}
              {suggestions.isSuccess && suggestions.data.length > 0 && (
                <ul className="mt-1 space-y-1">
                  {suggestions.data.map((suggestion) => (
                    <li key={`${suggestion.fromRef}>${suggestion.toRef}:${suggestion.kind}`} className="flex flex-wrap items-center gap-2">
                      <span className="text-ink-3">{suggestion.label}:</span>
                      <span>{suggestion.item.title}</span>
                      <span className="text-meta text-ink-3">{suggestion.item.domain}</span>
                      <Button
                        variant="secondary"
                        disabled={busy || confirmSuggestion.isPending || !observe.mutationsAllowed}
                        aria-label={t("relationSuggest.confirmLabel", { title: suggestion.item.title })}
                        onClick={() => confirmSuggestion.mutate(suggestion)}
                      >
                        {t("relationSuggest.confirm")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {confirmSuggestion.isError && <p role="alert" className="text-danger">{confirmSuggestion.error.message}</p>}
            </>
          )}
        </section>
      )}
      {canEdit && !observe.mutationsAllowed && <p className="text-meta text-ink-3">{t("relatedMedia.observeBlocked")}</p>}
      {remove.isError && <p role="alert" className="text-danger">{remove.error.message}</p>}
      {add.isError && (
        <p role="alert" className="text-danger">
          {add.error.message}
        </p>
      )}
    </details>
  );
}
