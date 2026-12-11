import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { consumeSensitiveRequest } from "../lib/issued-token.js";
import { formatDateTime } from "../lib/format.js";
import { Button, PageHeader, SectionLabel, StateChip } from "../components/ui/index.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { ShadowDomainBars } from "../components/ShadowDomainBars.js";

interface TakeoverState {
  state: { mode: "observe" | "shadow" | "partial" | "full" | "unmanaged" };
}

type ComparisonStatus =
  | "same_release"
  | "different_release"
  | "mediarr_no_candidate"
  | "acquisition_blocked"
  | "unmapped"
  | "representation_ambiguous"
  | "error";

interface ComparisonItem {
  donorEventId: string;
  occurredAt: string;
  itemTitle: string | null;
  donorReleaseTitle: string;
  donorQuality: string | null;
  donorIndexer: string | null;
  resourceRef: string | null;
  representationSlot: string | null;
  status: ComparisonStatus;
  reason: string;
  mediarr: {
    snapshotId: string | null;
    winnerTitle: string | null;
    winnerQuality: string | null;
    winnerFormatScore: number | null;
    winnerIndexers: string[];
    donorCandidateSeen: boolean;
    donorCandidateAccepted: boolean | null;
    donorCandidateRejections: string[];
  };
}

interface ComparisonResponse {
  reportId: string;
  report: {
    generatedAt: string;
    source: { app: "radarr" | "sonarr"; version: string | null; location: string };
    compared: number;
    counts: Record<ComparisonStatus, number>;
    items: ComparisonItem[];
  };
}

const STATUS_META: Record<ComparisonStatus, { label: MessageKey; tone: "success" | "info" | "warning" | "danger" | "neutral" }> = {
  same_release: { label: "shadow.status.same", tone: "success" },
  different_release: { label: "shadow.status.different", tone: "warning" },
  mediarr_no_candidate: { label: "shadow.status.noCandidate", tone: "info" },
  acquisition_blocked: { label: "shadow.status.blocked", tone: "warning" },
  unmapped: { label: "shadow.status.unmapped", tone: "neutral" },
  representation_ambiguous: { label: "shadow.status.representation", tone: "warning" },
  error: { label: "shadow.status.error", tone: "danger" },
};

export function ShadowComparisonPage() {
  const secret = useRef<{ app: "radarr" | "sonarr"; url: string; apiKey: string; limit: number } | null>(null);
  const [app, setApp] = useState<"radarr" | "sonarr">("radarr");
  const takeover = useQuery({
    queryKey: ["migration-takeover"],
    queryFn: () => api<TakeoverState>("/migration/takeover"),
    refetchInterval: 15_000,
  });
  const compare = useMutation({
    mutationFn: () =>
      consumeSensitiveRequest(secret, (body) =>
        api<ComparisonResponse>("/migration/shadow/compare", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ),
  });

  const mode = takeover.data?.state.mode;
  const allowed = mode === "observe" || mode === "shadow";
  const report = compare.data?.report;
  const reviewCount = report
    ? report.counts.unmapped +
      report.counts.representation_ambiguous +
      report.counts.acquisition_blocked +
      report.counts.error
    : 0;

  return (
    <div className="mx-auto min-w-0 max-w-[1600px] px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("shadow.eyebrow")}
        title={t("shadow.title")}
        subtitle={t("shadow.subtitle")}
        actions={
          <StateChip tone={allowed ? "success" : mode ? "warning" : "neutral"}>
            {mode ? t("shadow.mode", { mode: mode.toUpperCase() }) : t("shadow.mode.checking")}
          </StateChip>
        }
      />

      <ShadowDomainBars
        onCompare={(next) => {
          setApp(next);
          requestAnimationFrame(() => document.querySelector<HTMLInputElement>('input[name="url"]')?.focus());
        }}
      />

      <section className="mt-4 rounded-panel border border-rule bg-raised p-4">
        <SectionLabel>{t("shadow.compare.heading")}</SectionLabel>
        <p className="mt-1 max-w-4xl text-ui text-ink-3">
          {t("shadow.compare.intro")}
        </p>
        <p className="mt-1 max-w-4xl text-ui text-ink-3">
          {t("shadow.compare.secrets")}
        </p>

        {takeover.isError && (
          <p role="alert" className="mt-3 border-l-4 border-danger bg-danger/10 px-3 py-2 text-sm">
            {t("shadow.takeover.error")}{" "}
            <Button onClick={() => void takeover.refetch()}>{t("shadow.retry")}</Button>
          </p>
        )}
        {mode && !allowed && (
          <p role="alert" className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-sm">
            {t("shadow.notAllowed", { mode })}
          </p>
        )}

        <form
          className="mt-4 grid gap-3 lg:grid-cols-[10rem_minmax(16rem,1fr)_minmax(14rem,0.8fr)_8rem_auto] lg:items-end"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            if (!allowed || compare.isPending) return;
            const data = new FormData(event.currentTarget);
            const url = String(data.get("url") ?? "").trim();
            const apiKey = String(data.get("apiKey") ?? "").trim();
            const limit = Number(data.get("limit") ?? 5);
            if (!url || !apiKey) return;
            secret.current = { app, url, apiKey, limit: Number.isFinite(limit) ? limit : 5 };
            compare.reset();
            compare.mutate();
            const key = event.currentTarget.elements.namedItem("apiKey");
            if (key instanceof HTMLInputElement) key.value = "";
          }}
        >
          <label className="grid gap-1 text-xs text-ink-2">
            {t("shadow.form.donor")}
            <select
              name="app"
              value={app}
              onChange={(event) => setApp(event.target.value as "radarr" | "sonarr")}
              className="min-h-11 rounded-panel border border-rule bg-interactive px-3"
            >
              <option value="radarr">{t("shadowComparisonPage.radarr")}</option>
              <option value="sonarr">{t("shadowComparisonPage.sonarr")}</option>
            </select>
          </label>
          <label className="grid gap-1 text-xs text-ink-2">
            {t("shadow.form.url")}
            <input
              name="url"
              type="url"
              required
              placeholder={app === "radarr" ? "http://radarr:7878" : "http://sonarr:8989"}
              className="min-h-11 rounded-panel border border-rule bg-interactive px-3 text-xs"
            />
          </label>
          <label className="grid gap-1 text-xs text-ink-2">
            {t("shadow.form.apiKey")}
            <input
              name="apiKey"
              type="password"
              required
              autoComplete="off"
              className="min-h-11 rounded-panel border border-rule bg-interactive px-3 text-xs"
            />
          </label>
          <label className="grid gap-1 text-xs text-ink-2">
            {t("shadow.form.limit")}
            <select name="limit" defaultValue="5" className="min-h-11 rounded-panel border border-rule bg-interactive px-3">
              <option value="3">3</option>
              <option value="5">5</option>
              <option value="10">10</option>
            </select>
          </label>
          <Button type="submit" variant="primary" disabled={!allowed || compare.isPending || takeover.isPending}>
            {compare.isPending ? t("shadow.form.comparing") : t("shadow.form.submit")}
          </Button>
        </form>

        {compare.isError && (
          <p role="alert" className="mt-3 border-l-4 border-danger bg-danger/10 px-3 py-2 text-sm">
            {compare.error.message}
          </p>
        )}
      </section>

      {report && (
        <section className="mt-4" aria-live="polite">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Metric label={t("shadow.metric.compared")} value={report.compared} />
            <Metric label={t("shadow.status.same")} value={report.counts.same_release} tone="success" />
            <Metric label={t("shadow.status.different")} value={report.counts.different_release} tone="warning" />
            <Metric label={t("shadow.metric.review")} value={reviewCount} tone={reviewCount > 0 ? "warning" : "neutral"} />
          </div>
          <div className="mt-3 rounded-panel border border-rule bg-raised p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <SectionLabel>{t("shadow.evidence")}</SectionLabel>
                <p className="mt-1 text-xs text-ink-3">
                  {report.source.app} {report.source.version ?? t("shadow.unknownVersion")} ·{" "}
                  {t("shadow.generated", { at: formatDateTime(report.generatedAt) })}
                </p>
              </div>
              <span className="text-meta text-ink-3">
                {t("shadow.report", { id: compare.data?.reportId.slice(0, 8) ?? "" })}
              </span>
            </div>
            <div className="mt-3 space-y-2">
              {report.items.map((item) => {
                const meta = STATUS_META[item.status];
                return (
                  <article key={item.donorEventId} className="rounded-panel border border-rule bg-canvas p-3">
                    <div className="flex flex-wrap items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium">{item.itemTitle ?? t("shadow.unmappedItem")}</p>
                        <p className="mt-1 break-all font-mono text-meta text-ink-2">
                          {t("shadow.donorRelease", { title: item.donorReleaseTitle })}
                        </p>
                        <p className="mt-1 break-all font-mono text-meta text-ink-2">
                          {t("shadow.mediarrRelease", {
                            title: item.mediarr.winnerTitle ?? t("shadow.noSelected"),
                          })}
                        </p>
                      </div>
                      <StateChip tone={meta.tone}>{t(meta.label)}</StateChip>
                    </div>
                    <p className="mt-2 text-xs text-ink-3">{item.reason}</p>
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-meta tabular-nums text-ink-3">
                      {item.donorQuality && <span>{t("shadow.donorQuality", { quality: item.donorQuality })}</span>}
                      {item.representationSlot && <span>{t("shadow.slot", { slot: item.representationSlot })}</span>}
                      {item.mediarr.winnerQuality && <span>{t("shadow.mediarrQuality", { quality: item.mediarr.winnerQuality })}</span>}
                      {item.mediarr.winnerFormatScore != null && <span>{t("shadow.formatScore", { score: item.mediarr.winnerFormatScore })}</span>}
                    </div>
                    {item.mediarr.donorCandidateRejections.length > 0 && (
                      <details className="mt-2 text-xs">
                        <summary className="cursor-pointer text-ink-2">{t("shadow.whyNot")}</summary>
                        <ul className="mt-1 list-disc space-y-1 pl-5 text-ink-3">
                          {item.mediarr.donorCandidateRejections.map((reason) => <li key={reason}>{reason}</li>)}
                        </ul>
                      </details>
                    )}
                  </article>
                );
              })}
              {report.items.length === 0 && <p className="py-4 text-sm text-ink-3">{t("shadow.noItems")}</p>}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function Metric({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: number;
  tone?: "success" | "warning" | "neutral";
}) {
  return (
    <div className="rounded-panel border border-rule bg-raised p-3">
      <p className="text-label uppercase tracking-label text-ink-3">{label}</p>
      <div className="mt-2 flex items-center justify-between">
        <span className="text-2xl">{value}</span>
        <StateChip tone={tone}>{tone === "success" ? t("shadow.tone.aligned") : tone === "warning" ? t("shadow.tone.review") : t("shadow.tone.evidence")}</StateChip>
      </div>
    </div>
  );
}
