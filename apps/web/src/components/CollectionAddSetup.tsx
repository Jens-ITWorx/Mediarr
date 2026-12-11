import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "../lib/api.js";
import { summarizeAddRepresentationProfile } from "../lib/add-representation-profile.js";
import { buildAddLibraryTagFields, isLibraryTagCatalog } from "../lib/add-library-tags.js";
import { isCurrentLibraryAdmin } from "../lib/library-batch-authority.js";
import type { CollectionMemberSetup } from "../lib/collection-catalogue-flow.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SelectInput } from "./ui/index.js";

const named = z.object({ id: z.string().uuid(), name: z.string(), isDefault: z.boolean().optional() }).transform(row => ({ id: row.id, name: row.name, ...(row.isDefault !== undefined ? { isDefault: row.isDefault } : {}) }));
const references = z.object({ profiles: z.array(named).max(1000) });
const roots = z.object({ rootFolders: z.array(z.object({ id: z.string().uuid(), label: z.string(), domain: z.string().optional() }).transform(row => ({ id: row.id, label: row.label, ...(row.domain !== undefined ? { domain: row.domain } : {}) }))).max(1000) });
const profiles = z.object({ profiles: z.array(z.object({ id: z.string().uuid(), name: z.string(), domain: z.string(), isDefault: z.boolean(), updatedAt: z.string().min(1), slots: z.array(z.object({ key: z.string(), label: z.string(), qualityProfileId: z.string().uuid().nullable(), rootFolderId: z.string().uuid().nullable(), clientTag: z.string().nullable().optional(), lifecycle: z.object({ subtitlesEnabled: z.boolean().optional(), subtitleProfileId: z.string().uuid().nullable().optional() }).nullable().optional() })).min(1).max(100) })).max(1000) });

/** Uses the same setup summary and tag validation as canonical Add; no existing-film assignment. */
export function CollectionAddSetup({ scope, disabled, onChange }: { scope: readonly [string, boolean]; disabled: boolean; onChange: (setup: CollectionMemberSetup | null) => void }) {
  const qc = useQueryClient(), profileId = useId(), tagsId = useId(), callback = useRef(onChange);
  callback.current = onChange;
  const [selected, setSelected] = useState(""), [tagIds, setTagIds] = useState<number[]>([]);
  const read = useQuery({ queryKey: ["collection-add-setup", ...scope, "admin"], retry: false, staleTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      if (!isCurrentLibraryAdmin(qc, scope)) throw new Error(t("collectionCatalogue.reviewRequired"));
      const [rawProfiles, rawQuality, rawRoots, rawSubtitles, rawTags] = await Promise.all([
        api<unknown>("/representation-profiles?domain=movie", { signal }), api<unknown>("/policy/profiles", { signal }),
        api<unknown>("/root-folders?domain=movie", { signal }), api<unknown>("/subtitles/profiles", { signal }), api<unknown>("/library/tag-catalog", { signal }),
      ]);
      signal.throwIfAborted(); if (!isCurrentLibraryAdmin(qc, scope) || !isLibraryTagCatalog(rawTags)) throw new Error(t("collectionCatalogue.invalidEvidence"));
      const refs = { qualityProfiles: references.parse(rawQuality).profiles, rootFolders: roots.parse(rawRoots).rootFolders, subtitleProfiles: references.parse(rawSubtitles).profiles };
      return { summaries: profiles.parse(rawProfiles).profiles.map(profile => summarizeAddRepresentationProfile({ ...profile, slots: profile.slots.map(slot => ({ key: slot.key, label: slot.label, qualityProfileId: slot.qualityProfileId, rootFolderId: slot.rootFolderId, ...(slot.clientTag !== undefined ? { clientTag: slot.clientTag } : {}), ...(slot.lifecycle !== undefined ? { lifecycle: slot.lifecycle === null ? null : { ...(slot.lifecycle.subtitlesEnabled !== undefined ? { subtitlesEnabled: slot.lifecycle.subtitlesEnabled } : {}), ...(slot.lifecycle.subtitleProfileId !== undefined ? { subtitleProfileId: slot.lifecycle.subtitleProfileId } : {}) } } : {}) })) }, "movie", refs)), tags: rawTags };
    },
  });
  const data = read.isSuccess && !read.isFetching ? read.data : null, summary = data?.summaries.find(row => row.profile.id === selected);
  const setup = useMemo<CollectionMemberSetup | null>(() => {
    if (summary?.selectable && data && tagIds.length <= 256) {
      try { return { representationProfileId: summary.profile.id, expectedRepresentationProfileUpdatedAt: summary.profile.updatedAt, ...buildAddLibraryTagFields(data.tags, tagIds) }; }
      catch { /* Unknown/stale selections remain unreviewable. */ }
    }
    return null;
  }, [data, summary, tagIds]);
  useEffect(() => { callback.current(setup); }, [setup]);
  useEffect(() => () => callback.current(null), []);
  return <div className="space-y-3 rounded-control border border-rule p-3">
    <h3 className="font-medium">{t("collectionCatalogue.newFilmSetup")}</h3>
    <p className="text-meta">{t("collectionCatalogue.setupScope")}</p>
    {read.isFetching || read.isPending ? <p role="status">{t("collectionCatalogue.loading")}</p> : read.isError ? <QueryErrorState error={read.error} onRetry={() => void read.refetch()} code="COLLECTION-ADD-SETUP" /> : data && <>
      <label htmlFor={profileId} className="block text-ui">{t("collectionCatalogue.setupLabel")}</label><SelectInput id={profileId} disabled={disabled} value={selected} onChange={event => setSelected(event.target.value)}><option value="">{t("collectionCatalogue.chooseSetup")}</option>{data.summaries.map(row => <option key={row.profile.id} value={row.profile.id} disabled={!row.selectable}>{row.profile.name}</option>)}</SelectInput>
      {summary && <><ul className="space-y-2 text-meta">{summary.slots.map(slot => <li key={slot.key} className="break-words">{slot.label}: {slot.quality} / {slot.root} / {slot.subtitles}</li>)}</ul>{summary.diagnostics.map(diagnostic => <p key={diagnostic} className="text-meta">{diagnostic}</p>)}</>}
      <label htmlFor={tagsId} className="block text-ui">{t("collectionCatalogue.tagsLabel")}</label><SelectInput id={tagsId} multiple size={Math.min(5, Math.max(2, data.tags.catalog.length))} disabled={disabled} value={tagIds.map(String)} onChange={event => setTagIds([...event.currentTarget.selectedOptions].map(option => Number(option.value)))}>{data.tags.catalog.map(tag => <option key={tag.id} value={tag.id}>{tag.label}</option>)}</SelectInput>
      <p className="text-meta">{t("collectionCatalogue.tagsScope")}</p>
      <Button type="button" variant="ghost" disabled={disabled || read.isFetching} onClick={() => void read.refetch()}>{t("collectionCatalogue.refreshSetup")}</Button>
    </>}
  </div>;
}
