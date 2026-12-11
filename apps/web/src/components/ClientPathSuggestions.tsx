import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApiRequestError } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import {
  placeSuggestion,
  suggestionsFromObserved,
  type PathMapping,
} from "../lib/path-mapping-suggestion.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

interface Observed {
  remotePath: string;
  jobs: number;
  check: string;
}

interface Run {
  observed: Observed[];
  observedTruncated: boolean;
  roots: string[];
}

/**
 * ST053: in the download-client edit form, propose a remote→local mapping from the save folders
 * that this client's running downloads report and Mediarr cannot reach (the existing read-only
 * client path validation plus the root folders). A suggestion only prefills the form; the
 * operator saves it with the form's own Save, or not at all.
 */
export function ClientPathSuggestions({
  clientId,
  clientName,
  primary,
  additional,
  onUse,
  disabled,
}: {
  clientId: string;
  clientName: string;
  primary: PathMapping;
  additional: readonly PathMapping[];
  onUse: (next: { primary: PathMapping; additional: PathMapping[] }) => void;
  disabled: boolean;
}) {
  const read = useSettingsClientRead();
  const [requested, setRequested] = useState(false);
  const [used, setUsed] = useState<string | null>(null);
  const run = useQuery({
    queryKey: ["client-path-suggestions", clientId, ...(read.scope ?? [null, null]), read.role ?? null],
    enabled: requested && read.allowed,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }): Promise<Run> => {
      const [validation, { rootFolders }] = await Promise.all([
        read.read<{ observed: Observed[]; observedTruncated?: boolean }>(
          `/download-clients/${encodeURIComponent(clientId)}/path-validation`,
          signal
        ),
        read.read<{ rootFolders: { path?: unknown }[] }>("/root-folders", signal),
      ]);
      return {
        observed: Array.isArray(validation.observed) ? validation.observed : [],
        observedTruncated: validation.observedTruncated === true,
        roots: rootFolders.flatMap((root) => (typeof root.path === "string" ? [root.path] : [])),
      };
    },
  });
  if (!read.allowed) return null;
  const data = run.data;
  // The form's current (unsaved) mappings count as existing, so a used suggestion disappears.
  const existing = [primary, ...additional].filter((m) => m.remotePrefix.trim() && m.localPrefix.trim());
  const suggestions = data ? suggestionsFromObserved(data.observed, data.roots, existing) : [];
  const unreached = data ? data.observed.filter((folder) => folder.check !== "ok") : [];
  return (
    <div className="grid gap-2 border-t border-rule pt-3 text-meta">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          aria-label={t("clientPathSuggest.runFor", { clientName })}
          disabled={run.isFetching}
          onClick={() => {
            setUsed(null);
            if (requested) void run.refetch();
            else setRequested(true);
          }}
        >
          {run.isFetching ? t("clientPathSuggest.running") : t("clientPathSuggest.run")}
        </Button>
        <span className="text-ink-3">{t("clientPathSuggest.hint")}</span>
      </div>
      {run.isError && (
        <p role="alert" className="text-ink">
          {run.error instanceof ApiRequestError ? run.error.message : t("clientPathSuggest.failed")}
        </p>
      )}
      {data && (
        <div role="status" className="grid gap-2">
          {used && <p className="text-ink">{t("clientPathSuggest.used", { mapping: used })}</p>}
          {unreached.length === 0 ? (
            <p className="text-ink-2">
              {data.observed.length === 0 ? t("clientPathSuggest.noDownloads") : t("clientPathSuggest.allReachable")}
            </p>
          ) : suggestions.length === 0 ? (
            !used && <p className="text-ink-2">{t("clientPathSuggest.none")}</p>
          ) : (
            <ul className="grid gap-2">
              {suggestions.map((entry) => {
                const placement = placeSuggestion({ primary, additional }, entry.suggestion);
                const mapping = `${entry.suggestion.remotePrefix} → ${entry.suggestion.localPrefix}`;
                return (
                  <li key={mapping} className="grid gap-1 border-l-2 border-warning pl-2">
                    <span className="text-ink">
                      <span className="break-all">{entry.suggestion.remotePrefix}</span>
                      {" → "}
                      <span className="break-all">{entry.suggestion.localPrefix}</span>
                    </span>
                    <span className="text-ink-2">
                      {t("clientPathSuggest.from", {
                        folder: entry.remotePath,
                        jobs: formatNumber(entry.jobs),
                        root: entry.suggestion.rootPath,
                      })}
                    </span>
                    <span>
                      <Button
                        disabled={disabled || placement === null}
                        onClick={() => {
                          if (!placement) return;
                          onUse(placement);
                          setUsed(mapping);
                        }}
                      >
                        {t("clientPathSuggest.use")}
                      </Button>
                    </span>
                    {placement === null && <span className="text-ink-3">{t("clientPathSuggest.noRoom")}</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {data.observedTruncated && <p className="text-ink-3">{t("clientPathSuggest.truncated")}</p>}
        </div>
      )}
    </div>
  );
}
