import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button, TextInput } from "./ui/index.js";
import {
  KNOWN_ISSUES_BATCH,
  knownIssuesNotice,
  knownIssuesToAdd,
  type KnownIssuesResponse,
} from "../lib/comic-known-issues.js";

/**
 * OM067: "Add issue" first offers ComicVine's known issues that are not in the library as a
 * checklist. Each checked issue is added through the existing add-issue route, one by one.
 */
export function ComicKnownIssues({
  seriesId,
  effectsDisabled,
  disabledReason,
  onAdded,
}: {
  seriesId: string;
  effectsDisabled: boolean;
  disabledReason: string;
  onAdded: (message: string) => void;
}) {
  const qc = useQueryClient();
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const known = useQuery({
    queryKey: ["comics", "series", seriesId, "known-issues"],
    queryFn: ({ signal }) => api<KnownIssuesResponse>(`/comics/series/${seriesId}/known-issues`, { signal }),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const missing = known.data?.status === "ok" ? known.data.missing : [];
  const add = useMutation({
    mutationFn: async () => {
      const batch = knownIssuesToAdd(missing, checked);
      let added = 0;
      let failed = 0;
      for (const issue of batch) {
        try {
          await api(`/comics/series/${seriesId}/issues`, {
            method: "POST",
            body: JSON.stringify({
              issueIdentifier: issue.issueIdentifier,
              ...(issue.title ? { title: issue.title } : {}),
            }),
          });
          added += 1;
        } catch {
          failed += 1;
        }
      }
      return { added, failed };
    },
    onSuccess: async ({ added, failed }) => {
      setChecked(new Set());
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["comics", "series", seriesId] }),
        qc.invalidateQueries({ queryKey: ["comics", "wanted", seriesId] }),
      ]);
      onAdded(
        failed > 0
          ? t("comicKnownIssues.addedWithFailures", { added, failed })
          : t("comicKnownIssues.added", { added })
      );
    },
  });
  const notice = knownIssuesNotice(known.data);
  const toggle = (id: string, on: boolean) =>
    setChecked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const selectedCount = knownIssuesToAdd(missing, checked).length;

  return (
    <section aria-labelledby="comic-known-issues-title" className="grid gap-2 border-b border-rule p-4">
      <h3 id="comic-known-issues-title" className="text-ui font-semibold">{t("comicKnownIssues.heading")}</h3>
      {known.isPending && <p role="status" className="text-meta text-ink-3">{t("comicKnownIssues.loading")}</p>}
      {known.isError && <p role="alert" className="text-meta text-danger">{known.error.message}</p>}
      {notice && <p className="text-meta text-ink-2">{t(notice)}</p>}
      {known.data?.status === "ok" && missing.length > 0 && (
        <>
          <p className="text-meta text-ink-3">
            {t("comicKnownIssues.summary", {
              missing: missing.length,
              known: known.data.knownTotal,
              owned: known.data.inLibrary,
            })}
            {known.data.unnumbered > 0 ? ` ${t("comicKnownIssues.unnumbered", { count: known.data.unnumbered })}` : ""}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              onClick={() => setChecked(new Set(missing.slice(0, KNOWN_ISSUES_BATCH).map((issue) => issue.externalId)))}
            >
              {t("comicKnownIssues.selectFirst", { count: Math.min(missing.length, KNOWN_ISSUES_BATCH) })}
            </Button>
            <Button variant="ghost" disabled={checked.size === 0} onClick={() => setChecked(new Set())}>
              {t("comicKnownIssues.selectNone")}
            </Button>
          </div>
          <ul aria-label={t("comicKnownIssues.listLabel")} className="max-h-64 overflow-y-auto border-y border-rule">
            {missing.map((issue) => (
              <li key={issue.externalId} className="border-b border-rule last:border-b-0">
                <label className="flex min-h-11 items-center gap-2 px-1 text-meta md:min-h-8">
                  <TextInput
                    type="checkbox"
                    className="w-auto"
                    checked={checked.has(issue.externalId)}
                    onChange={(event) => toggle(issue.externalId, event.target.checked)}
                  />
                  <span className="font-medium text-ink">#{issue.issueIdentifier}</span>
                  {issue.title ? <span className="truncate text-ink-2">{issue.title}</span> : null}
                </label>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {effectsDisabled && <p className="text-meta text-ink-3">{disabledReason}</p>}
            <Button
              variant="primary"
              disabled={effectsDisabled || selectedCount === 0 || add.isPending}
              onClick={() => add.mutate()}
            >
              {add.isPending ? t("comicKnownIssues.adding") : t("comicKnownIssues.addChecked", { count: selectedCount })}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
