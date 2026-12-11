import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApiRequestError } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface PathValidation {
  mappings: { remotePrefix: string; localPrefix: string; local: string }[];
  observed: { remotePath: string; jobs: number; check: string; mappedTo: string | null }[];
  jobsInspected: number;
  observedTruncated: boolean;
  verdict: "ok" | "problems" | "no_evidence";
  summary: string;
}

const LOCAL_LABEL: Record<string, string> = {
  ok: "reachable",
  missing: "local folder missing",
  not_a_directory: "local path is not a folder",
  not_readable: "local folder not readable",
};
const OBSERVED_LABEL: Record<string, string> = {
  ok: "maps to a reachable folder",
  unmapped: "no mapping covers this folder",
  unreachable: "mapped folder is missing or outside its root",
};

/** Read-only proof that the client's reported save folders map to folders Mediarr can read. */
export function ClientPathCheck({
  clientId,
  clientName,
}: {
  clientId: string;
  clientName: string;
}) {
  const read = useSettingsClientRead();
  const [requested, setRequested] = useState(false);
  const check = useQuery({
    queryKey: ["client-path-validation", clientId, ...(read.scope ?? [null, null]), read.role ?? null],
    enabled: requested && read.allowed,
    retry: false,
    queryFn: ({ signal }) =>
      read.read<PathValidation>(`/download-clients/${encodeURIComponent(clientId)}/path-validation`, signal),
  });
  const data = check.data;
  return (
    <div className="mt-2 text-meta">
      <Button
        variant="ghost"
        aria-label={t("clientPathCheck.checkDownloadPathsFor", { clientName })}
        onClick={() => (requested ? void check.refetch() : setRequested(true))}
        disabled={check.isFetching || !read.allowed}
      >
        {check.isFetching ? t("clientPathCheck.checkingPaths") : t("clientPathCheck.checkPaths")}
      </Button>
      {check.isError && (
        <p role="alert" className="mt-1 text-danger">
          {check.error instanceof ApiRequestError
            ? check.error.message
            : t("clientPathCheck.thePathCheckFailed")}
        </p>
      )}
      {data && (
        <div role="status" className="mt-1 space-y-1">
          <p
            className={
              data.verdict === "problems" ? "border-l-2 border-warning pl-2 text-ink" : "text-ink-2"
            }
          >
            {data.summary}
          </p>
          {data.mappings.length > 0 && (
            <ul className="space-y-0.5 text-meta text-ink-3">
              {data.mappings.map((mapping) => (
                <li key={`${mapping.remotePrefix}→${mapping.localPrefix}`} className="break-all">
                  {mapping.remotePrefix} → {mapping.localPrefix}:{" "}
                  {LOCAL_LABEL[mapping.local] ?? mapping.local}
                </li>
              ))}
            </ul>
          )}
          {data.observed.length > 0 && (
            <ul className="space-y-0.5 font-mono text-meta text-ink-3">
              {data.observed.map((folder) => (
                <li key={folder.remotePath} className="break-all">
                  {(Boolean(folder.jobs === 1) ? t("clientPathCheck.job", { remotePath: folder.remotePath, jobs: folder.jobs, value: OBSERVED_LABEL[folder.check] ?? folder.check }) : t("clientPathCheck.jobs", { remotePath: folder.remotePath, jobs: folder.jobs, value: OBSERVED_LABEL[folder.check] ?? folder.check }))}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
