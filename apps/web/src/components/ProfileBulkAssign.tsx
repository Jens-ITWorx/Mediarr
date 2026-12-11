import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import {
  MASS_EDIT_LIMIT,
  chunk,
  massEditBody,
  summarizeMassEdit,
  type MassEditChange,
  type MassEditItemResult,
} from "../lib/library-mass-edit.js";
import { requireMassEditEvidence } from "../lib/library-batch-evidence.js";
import {
  bulkAssignQueryString,
  bulkAssignYearProblem,
  parseBulkAssignCandidates,
  titlesToMove,
  type BulkAssignFilters,
} from "../lib/profile-bulk-assign.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SelectInput, TextInput } from "./ui/index.js";

type Preview = ReturnType<typeof summarizeMassEdit> & { key: string; change: MassEditChange; domain: "movie" | "series" };

/**
 * ST017: "Assign to…" from the profile editor. Filters (domain, current setup, tag, year) show how
 * many titles match before anything happens; the change is previewed and then applied through the
 * existing guarded /library/mass-edit, item by item with its reviewed revision.
 */
export function ProfileBulkAssign({ profileId, profileName, disabled }: { profileId: string; profileName: string; disabled: boolean }) {
  const qc = useQueryClient();
  const idBase = useId();
  const [open, setOpen] = useState(false);
  const [filters, setFilters] = useState<BulkAssignFilters>({ domain: "movie", currentSetup: "any", tagId: "", yearFrom: "", yearTo: "" });
  const [setupId, setSetupId] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const yearProblem = bulkAssignYearProblem(filters);
  const query = bulkAssignQueryString(filters);
  const candidates = useQuery({
    queryKey: ["profile-bulk-assign", profileId, query],
    enabled: open && !yearProblem,
    retry: false,
    queryFn: async ({ signal }) => {
      const parsed = parseBulkAssignCandidates(
        await api<unknown>(`/policy/profiles/${encodeURIComponent(profileId)}/bulk-assign-candidates?${query}`, { signal })
      );
      if (!parsed) throw new Error(t("st017.invalid"));
      return parsed;
    },
  });
  const tags = useQuery({
    queryKey: ["library-edit-tags", "profile-bulk-assign"],
    enabled: open,
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) => api<{ catalog: { id: number; label: string }[] }>("/library/tag-catalog", { signal }),
  });
  const setup = candidates.data?.setups.find((item) => item.id === setupId) ?? null;
  const ids = candidates.data && setup ? titlesToMove(candidates.data, setup.id) : [];
  const key = JSON.stringify([query, setupId, ids]);
  const currentPreview = preview?.key === key ? preview : null;
  const update = (patch: Partial<BulkAssignFilters>) => {
    setFilters((current) => ({ ...current, ...patch }));
    setNotice(null);
  };

  const run = useMutation({
    mutationFn: async (dryRun: boolean) => {
      if (!setup || (!dryRun && !currentPreview)) throw new Error(t("st017.reviewFirst"));
      const change: MassEditChange = dryRun
        ? { representationProfile: { representationProfileId: setup.id, expectedRepresentationProfileUpdatedAt: setup.updatedAt } }
        : currentPreview!.change;
      const domain = dryRun ? filters.domain : currentPreview!.domain;
      const revisions = currentPreview?.revisions ?? {};
      const targets = dryRun ? ids : Object.keys(revisions);
      const results: MassEditItemResult[] = [];
      for (const batch of chunk(targets, MASS_EDIT_LIMIT)) {
        const response = await api<unknown>("/library/mass-edit", {
          method: "POST",
          body: JSON.stringify(massEditBody(domain, batch, change, dryRun, revisions)),
        });
        results.push(...requireMassEditEvidence(response, batch, domain, dryRun, change));
      }
      return { dryRun, summary: summarizeMassEdit(results, true), change, domain };
    },
    onSuccess: ({ dryRun, summary, change, domain }) => {
      if (dryRun) {
        setPreview({ ...summary, key, change, domain });
        return;
      }
      setPreview(null);
      setNotice(t("st017.applied", { changed: summary.changed, unchanged: summary.unchanged, failed: summary.failed.length }));
      void qc.invalidateQueries({ queryKey: ["profile-bulk-assign", profileId] });
    },
    onError: (error, dryRun) => {
      setPreview(null);
      const reason = error instanceof Error ? error.message : t("st017.failed");
      setNotice(dryRun ? reason : t("st017.uncertain", { reason }));
    },
  });

  return (
    <details className="mt-4 rounded-panel border border-rule bg-raised p-3 text-ui" onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink-2 md:min-h-0">{t("st017.title", { name: profileName })}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("st017.description")}</p>
      <fieldset disabled={disabled || run.isPending} className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <legend className="sr-only">{t("st017.filters")}</legend>
        <FormField label={t("st017.domain")} htmlFor={`${idBase}-domain`}>
          <SelectInput
            id={`${idBase}-domain`}
            value={filters.domain}
            onChange={(event) => {
              update({ domain: event.target.value as "movie" | "series", currentSetup: "any" });
              setSetupId("");
            }}
          >
            <option value="movie">{t("st055.domain.movie")}</option>
            <option value="series">{t("st055.domain.series")}</option>
          </SelectInput>
        </FormField>
        <FormField label={t("st017.currentSetup")} htmlFor={`${idBase}-current`}>
          <SelectInput id={`${idBase}-current`} value={filters.currentSetup} onChange={(event) => update({ currentSetup: event.target.value })}>
            <option value="any">{t("st017.anySetup")}</option>
            <option value="none">{t("st017.defaultSetup")}</option>
            {(candidates.data?.allSetups ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </SelectInput>
        </FormField>
        <FormField label={t("st017.tag")} htmlFor={`${idBase}-tag`}>
          <SelectInput id={`${idBase}-tag`} value={filters.tagId} onChange={(event) => update({ tagId: event.target.value })}>
            <option value="">{t("st017.anyTag")}</option>
            {(tags.data?.catalog ?? []).map((tag) => (
              <option key={tag.id} value={String(tag.id)}>
                {tag.label}
              </option>
            ))}
          </SelectInput>
        </FormField>
        <FormField label={t("st017.yearFrom")} htmlFor={`${idBase}-from`}>
          <TextInput id={`${idBase}-from`} type="number" min="1800" max="3000" value={filters.yearFrom} aria-invalid={yearProblem} onChange={(event) => update({ yearFrom: event.target.value })} />
        </FormField>
        <FormField label={t("st017.yearTo")} htmlFor={`${idBase}-to`}>
          <TextInput id={`${idBase}-to`} type="number" min="1800" max="3000" value={filters.yearTo} aria-invalid={yearProblem} onChange={(event) => update({ yearTo: event.target.value })} />
        </FormField>
        <FormField label={t("st017.setup")} htmlFor={`${idBase}-setup`} hint={t("st017.setupHint")}>
          <SelectInput id={`${idBase}-setup`} value={setupId} onChange={(event) => setSetupId(event.target.value)}>
            <option value="">{t("st017.chooseSetup")}</option>
            {(candidates.data?.setups ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </SelectInput>
        </FormField>
      </fieldset>
      <div className="mt-3 text-meta" aria-live="polite">
        {yearProblem ? <p className="text-danger">{t("st017.yearProblem")}</p> : null}
        {candidates.isError ? <p role="alert" className="text-danger">{candidates.error.message}</p> : null}
        {candidates.isPending && open && !yearProblem ? <p className="text-ink-3">{t("st017.counting")}</p> : null}
        {candidates.data ? (
          <>
            {candidates.data.setups.length === 0 ? <p className="text-warning">{t("st017.noSetups")}</p> : null}
            <p className="text-ink-2">
              {t("st017.matching", { count: formatNumber(candidates.data.total) })}
              {setup ? ` · ${t("st017.toMove", { count: formatNumber(ids.length), setup: setup.name })}` : ""}
            </p>
            {candidates.data.truncated ? <p className="text-warning">{t("st017.truncated", { count: formatNumber(candidates.data.total) })}</p> : null}
          </>
        ) : null}
        {currentPreview ? (
          <p className="mt-1 text-ink-2">
            {t("st017.previewSummary", {
              changed: currentPreview.changed,
              unchanged: currentPreview.unchanged,
              failed: currentPreview.failed.length,
            })}
          </p>
        ) : null}
        {notice ? <p role="status" className="mt-1 text-ink-2">{notice}</p> : null}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="secondary" disabled={disabled || run.isPending || !setup || ids.length === 0} onClick={() => run.mutate(true)}>
          {t("st017.preview")}
        </Button>
        <Button disabled={disabled || run.isPending || !currentPreview || currentPreview.changed === 0} onClick={() => run.mutate(false)}>
          {t("st017.apply", { count: currentPreview?.changed ?? 0 })}
        </Button>
      </div>
    </details>
  );
}
