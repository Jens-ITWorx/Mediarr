import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import {
  conflictFields,
  conflictResolutions,
  sameChoice,
  type ConflictChoice,
} from "../lib/book-metadata-conflicts.js";
import { formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

interface Field {
  field: string;
  value: unknown;
  sourceProvider: string;
  fetchedAt: string;
  candidates: { value: unknown; sourceProvider: string; fetchedAt: string }[];
}

function shown(value: unknown): string {
  if (value === null || value === undefined) return t("bookConflicts.empty");
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * OM029 — per conflicting field, the current value and each provider's candidate side by side; one
 * choice per field and one Save. The chosen value is saved locked; the field's conflict is cleared.
 */
export function BookMetadataConflicts({
  workId,
  fields,
  canWrite,
  blockedReason,
}: {
  workId: string;
  fields: Field[];
  canWrite: boolean;
  blockedReason: string | null;
}) {
  const qc = useQueryClient();
  const conflicts = conflictFields(fields);
  const [choices, setChoices] = useState<Record<string, ConflictChoice | undefined>>({});
  const resolutions = conflictResolutions(conflicts, choices);
  const save = useMutation({
    mutationFn: () =>
      api<{ resolved: unknown[] }>(`/books/works/${workId}/metadata-conflicts`, {
        method: "POST",
        body: JSON.stringify({ resolutions }),
      }),
    onSuccess: async () => {
      setChoices({});
      await qc.invalidateQueries({ queryKey: ["books", "work", workId] });
    },
    onError: () => void qc.invalidateQueries({ queryKey: ["books", "work", workId] }),
  });
  if (conflicts.length === 0) return null;
  const choose = (field: string, choice: ConflictChoice) =>
    setChoices((current) => ({ ...current, [field]: choice }));
  return (
    <section aria-label={t("bookConflicts.heading")} className="mt-6 border-y border-warning/40 py-3">
      <h2 className="text-ui font-semibold">{t("bookConflicts.heading")}</h2>
      <p className="mt-1 text-meta text-ink-3">{t("bookConflicts.intro")}</p>
      <div className="mt-2 grid gap-3">
        {conflicts.map((field) => (
          <div
            key={field.field}
            role="group"
            aria-label={t("bookConflicts.fieldGroup", { field: field.field })}
            className="grid gap-1.5 border-b border-rule pb-3 last:border-b-0"
          >
            <p className="text-ui font-medium">{field.field}</p>
            <div className="grid gap-1.5 md:grid-cols-2">
              <Button
                variant={sameChoice(choices[field.field], { kind: "current" }) ? "primary" : "secondary"}
                aria-pressed={sameChoice(choices[field.field], { kind: "current" })}
                className="h-auto justify-start whitespace-normal py-2 text-left"
                disabled={!canWrite || save.isPending}
                onClick={() => choose(field.field, { kind: "current" })}
              >
                <span className="grid min-w-0 gap-0.5">
                  <span className="text-meta">{t("bookConflicts.current", { source: field.sourceProvider })}</span>
                  <span className="[overflow-wrap:anywhere]">{shown(field.value)}</span>
                </span>
              </Button>
              {field.candidates.map((candidate) => {
                const choice: ConflictChoice = { kind: "candidate", provider: candidate.sourceProvider };
                const active = sameChoice(choices[field.field], choice);
                return (
                  <Button
                    key={candidate.sourceProvider}
                    variant={active ? "primary" : "secondary"}
                    aria-pressed={active}
                    className="h-auto justify-start whitespace-normal py-2 text-left"
                    disabled={!canWrite || save.isPending}
                    onClick={() => choose(field.field, choice)}
                  >
                    <span className="grid min-w-0 gap-0.5">
                      <span className="text-meta">
                        {t("bookConflicts.candidate", { source: candidate.sourceProvider, date: formatDateTime(candidate.fetchedAt) })}
                      </span>
                      <span className="[overflow-wrap:anywhere]">{shown(candidate.value)}</span>
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          disabled={!canWrite || save.isPending || resolutions.length === 0}
          onClick={() => save.mutate()}
        >
          {save.isPending ? t("bookConflicts.saving") : t("bookConflicts.save", { count: resolutions.length })}
        </Button>
        {!canWrite && blockedReason && <span className="text-meta text-ink-3">{blockedReason}</span>}
        {save.isSuccess && <span role="status" className="text-meta text-ink-2">{t("bookConflicts.saved")}</span>}
        {save.isError && <span role="alert" className="text-meta text-danger">{save.error.message}</span>}
      </div>
    </section>
  );
}
