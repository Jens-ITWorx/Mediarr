import { t } from "../i18n/messages.js";
export interface IncidentExplanationView {
  what: string;
  why: string;
  impact: string;
  dataSafety: string;
  attempted: string;
  recommended: string;
}

export const EXPLANATION_ROWS: { key: keyof IncidentExplanationView; label: string }[] = [
  { key: "why", get label() { return t("incidentExplanation.why"); } },
  { key: "impact", get label() { return t("incidentExplanation.impact"); } },
  { key: "dataSafety", get label() { return t("incidentExplanation.dataSafety"); } },
  { key: "attempted", get label() { return t("incidentExplanation.mediarrAlready"); } },
  { key: "recommended", get label() { return t("incidentExplanation.nextStep"); } },
];

/** The incident's what/why/impact/data-safety/attempted/next-step, collapsed by default. */
export function IncidentExplanation({
  explanation,
  title,
}: {
  explanation: IncidentExplanationView | null | undefined;
  title: string;
}) {
  if (!explanation) return null;
  return (
    <details className="mt-1 w-full text-meta text-ink-2">
      <summary className="cursor-pointer text-accent" aria-label={t("incidentExplanation.explain", { title })}>{t("incidentExplanation.whyImpactAndNextStep")}</summary>
      <p className="mt-1 text-ink">{explanation.what}</p>
      <dl className="mt-1 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-[max-content_1fr]">
        {EXPLANATION_ROWS.map((row) => (
          <div key={row.key} className="contents">
            <dt className="font-medium text-ink-3">{row.label}</dt>
            <dd>{explanation[row.key]}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
