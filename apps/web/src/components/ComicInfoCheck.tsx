import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

type Field = "series" | "number" | "title" | "volume" | "year" | "writer" | "penciller" | "publisher" | "summary";
type Check =
  | {
      state: "present";
      fields: Partial<Record<Field, string>>;
      missing: Field[];
      /** OM068 compare: where the archive disagrees with Mediarr (nothing is ever written) */
      differs?: { field: "series" | "number" | "title"; archive: string; mediarr: string }[];
    }
  | { state: "absent" | "noFile" | "notZip" | "unreadable" };

/**
 * OM068: checks on request whether the issue's archive carries ComicInfo.xml and shows what it
 * says. Read only; writing metadata into an existing library file is not offered.
 */
export function ComicInfoCheck({ issueId, hasFile }: { issueId: string; hasFile: boolean }) {
  const [requested, setRequested] = useState(false);
  const check = useQuery({
    queryKey: ["comics", "comicinfo", issueId],
    queryFn: ({ signal }) => api<Check>(`/comics/issues/${encodeURIComponent(issueId)}/comicinfo`, { signal }),
    enabled: requested,
    staleTime: 60_000,
  });
  if (!hasFile) return null;
  return (
    <section aria-labelledby={`comicinfo-${issueId}`} className="mt-3 grid gap-2 border-t border-rule pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`comicinfo-${issueId}`} className="text-ui font-semibold">{t("comicInfoCheck.title")}</h3>
        {check.data?.state === "present" ? (
          <StateChip tone={check.data.missing.length ? "warning" : "success"}>
            {check.data.missing.length ? t("comicInfoCheck.partial") : t("comicInfoCheck.complete")}
          </StateChip>
        ) : check.data ? (
          <StateChip tone={check.data.state === "absent" ? "warning" : "neutral"}>{t(`comicInfoCheck.state.${check.data.state}` as MessageKey)}</StateChip>
        ) : null}
        <Button variant="secondary" disabled={check.isFetching} onClick={() => (requested ? void check.refetch() : setRequested(true))}>
          {check.isFetching ? t("comicInfoCheck.checking") : requested ? t("comicInfoCheck.recheck") : t("comicInfoCheck.check")}
        </Button>
      </div>
      <p className="text-meta text-ink-3">{t("comicInfoCheck.hint")}</p>
      {check.isError && <p role="alert" className="text-meta text-danger">{check.error instanceof Error ? check.error.message : t("common.error")}</p>}
      {check.data?.state === "present" && (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-meta">
            {(Object.entries(check.data.fields) as [Field, string][]).map(([field, value]) => (
              <div key={field} className="contents">
                <dt className="text-ink-3">{t(`comicInfoCheck.field.${field}` as MessageKey)}</dt>
                <dd className="break-words text-ink-2">{value}</dd>
              </div>
            ))}
          </dl>
          {check.data.missing.length > 0 && (
            <p className="text-meta text-ink-3">
              {t("comicInfoCheck.missing", {
                fields: check.data.missing.map((field) => t(`comicInfoCheck.field.${field}` as MessageKey)).join(", "),
              })}
            </p>
          )}
          {check.data.differs && check.data.differs.length > 0 && (
            <ul className="text-meta text-warning">
              {check.data.differs.map((difference) => (
                <li key={difference.field} className="break-words">
                  {t("om068.differs", {
                    field: t(`comicInfoCheck.field.${difference.field}` as MessageKey),
                    archive: difference.archive,
                    mediarr: difference.mediarr,
                  })}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
