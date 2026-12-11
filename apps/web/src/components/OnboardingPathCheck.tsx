import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { ApiRequestError } from "../lib/api.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { suggestPathMapping } from "../lib/path-mapping-suggestion.js";
import { t } from "../i18n/messages.js";
import { Button, LedgerRow, SectionLabel, StateChip } from "./ui/index.js";

interface ClientRow {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  settings: Record<string, unknown>;
}

interface PathValidation {
  mappings: { remotePrefix: string; localPrefix: string; local: string }[];
  observed: { remotePath: string; jobs: number; check: string; mappedTo: string | null }[];
  verdict: "ok" | "problems" | "no_evidence";
  summary: string;
}

type ClientResult =
  | { client: ClientRow; validation: PathValidation; error: null }
  | { client: ClientRow; validation: null; error: string };

interface PathCheckRun {
  roots: string[];
  results: ClientResult[];
}

function configuredMappings(settings: Record<string, unknown>): { remotePrefix: string; localPrefix: string }[] {
  const value = settings.pathMappings;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is { remotePrefix: string; localPrefix: string } =>
      !!item &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).remotePrefix === "string" &&
      typeof (item as Record<string, unknown>).localPrefix === "string"
  );
}

const VERDICT_KEY = {
  ok: "onboardingPaths.verdict.ok",
  problems: "onboardingPaths.verdict.problems",
  no_evidence: "onboardingPaths.verdict.noEvidence",
} as const;

/**
 * SN069: the existing per-client path validation as an onboarding step. Every enabled download
 * client is checked in turn (read-only: the client's job list and local folder stats). For a save
 * folder Mediarr cannot reach, a remote-to-local mapping is SUGGESTED from the root folders; it is
 * never applied: the operator saves it in the download-client settings.
 */
export function OnboardingPathCheck() {
  const read = useSettingsClientRead();
  const [requested, setRequested] = useState(false);
  const run = useQuery({
    queryKey: ["onboarding-path-check", ...(read.scope ?? [null, null]), read.role ?? null],
    enabled: requested && read.allowed,
    retry: false,
    queryFn: async ({ signal }): Promise<PathCheckRun> => {
      const [{ clients }, { rootFolders }] = await Promise.all([
        read.read<{ clients: ClientRow[] }>("/download-clients", signal),
        read.read<{ rootFolders: { path?: unknown }[] }>("/root-folders", signal),
      ]);
      const roots = rootFolders.flatMap((root) => (typeof root.path === "string" ? [root.path] : []));
      const results: ClientResult[] = [];
      // one client at a time: each check lists that client's jobs and stats local folders
      for (const client of clients.filter((entry) => entry.enabled)) {
        try {
          const validation = await read.read<PathValidation>(
            `/download-clients/${encodeURIComponent(client.id)}/path-validation`,
            signal
          );
          results.push({ client, validation, error: null });
        } catch (error) {
          signal.throwIfAborted();
          results.push({
            client,
            validation: null,
            error: error instanceof ApiRequestError ? error.message : t("onboardingPaths.failed"),
          });
        }
      }
      return { roots, results };
    },
  });
  if (!read.allowed) return null;
  const data = run.data;
  return (
    <section id="onboarding-step-paths" className="mt-6 scroll-mt-24">
      <SectionLabel>{t("onboardingPaths.title")}</SectionLabel>
      <p className="mt-2 text-meta text-ink-3">{t("onboardingPaths.hint")}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          disabled={run.isFetching}
          onClick={() => (requested ? void run.refetch() : setRequested(true))}
        >
          {run.isFetching ? t("onboardingPaths.running") : data ? t("onboardingPaths.again") : t("onboardingPaths.start")}
        </Button>
      </div>
      {run.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {run.error instanceof ApiRequestError ? run.error.message : t("onboardingPaths.failed")}
        </p>
      )}
      {data && (
        <div role="status" className="mt-2">
          {data.results.length === 0 ? (
            <p className="text-meta text-ink-3">
              {t("onboardingPaths.noClients")}{" "}
              <Link to="/settings" hash="download-clients" className="underline decoration-rule underline-offset-4 hover:decoration-accent">
                {t("onboardingPaths.openClients")}
              </Link>
            </p>
          ) : (
            data.results.map((result) => (
              <ClientPathResult key={result.client.id} result={result} roots={data.roots} />
            ))
          )}
        </div>
      )}
    </section>
  );
}

function ClientPathResult({ result, roots }: { result: ClientResult; roots: string[] }) {
  const { client } = result;
  const validation = result.validation;
  const tone = !validation ? "danger" : validation.verdict === "ok" ? "success" : validation.verdict === "problems" ? "warning" : "neutral";
  const unreachable = validation?.observed.filter((folder) => folder.check !== "ok") ?? [];
  const existing = configuredMappings(client.settings);
  return (
    <LedgerRow
      state={
        <StateChip tone={tone}>
          {validation ? t(VERDICT_KEY[validation.verdict]) : t("onboardingPaths.verdict.failed")}
        </StateChip>
      }
    >
      <div className="grid gap-1">
        <span className="text-ui font-medium text-ink">{client.name}</span>
        {validation ? (
          <p className="text-meta text-ink-2">{validation.summary}</p>
        ) : (
          <p role="alert" className="text-meta text-danger">{result.error}</p>
        )}
        {unreachable.length > 0 && (
          <ul className="grid gap-1.5 text-meta">
            {unreachable.map((folder) => {
              const suggestion = suggestPathMapping(folder.remotePath, roots, existing);
              return (
                <li key={folder.remotePath} className="grid gap-0.5 border-l-2 border-warning pl-2">
                  <span className="break-all text-ink">{folder.remotePath}</span>
                  <span className="text-ink-3">
                    {folder.check === "unmapped" ? t("onboardingPaths.unmapped") : t("onboardingPaths.unreachable")}
                  </span>
                  {suggestion ? (
                    <span className="text-ink-2">
                      {t("onboardingPaths.suggestion")}{" "}
                      <span className="break-all text-ink">{suggestion.remotePrefix}</span>
                      {" → "}
                      <span className="break-all text-ink">{suggestion.localPrefix}</span>
                      {". "}
                      {t("onboardingPaths.suggestionFrom", { root: suggestion.rootPath })}{" "}
                      <Link to="/settings" hash="download-clients" className="underline decoration-rule underline-offset-4 hover:decoration-accent">
                        {t("onboardingPaths.openMapping")}
                      </Link>
                    </span>
                  ) : (
                    <span className="text-ink-3">
                      {t("onboardingPaths.noSuggestion")}{" "}
                      <Link to="/settings" hash="download-clients" className="underline decoration-rule underline-offset-4 hover:decoration-accent">
                        {t("onboardingPaths.openMapping")}
                      </Link>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </LedgerRow>
  );
}
