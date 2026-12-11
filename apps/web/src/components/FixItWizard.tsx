import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface RepairCandidate {
  id: string;
  kind: string;
  title: string;
  detail: string;
  actionable: boolean;
  reviewReason: string | null;
}
interface RepairBatch {
  dryRun: boolean;
  requested: number;
  planned: number;
  applied: number;
}
interface IntegritySummary {
  scannedAt: string | null;
  unknownFileCount?: number;
  staleFileRecordCount?: number;
  brokenHardlinkCount?: number;
  caseFoldCollisionCount?: number;
}

/** Order-independent identity of a candidate id set. */
export function safeIdsSignature(ids: readonly string[]): string {
  return JSON.stringify([...ids].sort());
}

/**
 * Guided "Fix it for me" (master TODO 359). One pass over what the integrity scan found: the
 * deterministic, metadata-only repairs (restore presence, rebuild ownership; never media bytes)
 * are previewed as a dry run and then applied together through the journaled Workbench repair;
 * everything that needs judgement is listed with where to review it, never guessed.
 */
export function FixItWizard() {
  const session = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const admin = session.data?.user.role === "admin";
  const repairs = useQuery({
    queryKey: ["fix-it", "repairs"],
    queryFn: () => api<{ candidates: RepairCandidate[] }>("/workbench/repairs?mode=all&limit=5000"),
    enabled: open && admin,
  });
  const report = useQuery({
    queryKey: ["fix-it", "report"],
    queryFn: () => api<IntegritySummary>("/library/integrity/report"),
    enabled: open && admin,
  });
  const safe = (repairs.data?.candidates ?? []).filter((candidate) => candidate.actionable);
  const review = (repairs.data?.candidates ?? []).filter((candidate) => !candidate.actionable);
  const candidates = repairs.data?.candidates;
  const safeIds = useMemo(
    () => (candidates ?? []).filter((c) => c.actionable).map((c) => c.id),
    [candidates]
  );
  const safeSignature = safeIdsSignature(safeIds);
  const run = (candidateIds: readonly string[], dryRun: boolean) =>
    api<RepairBatch>(dryRun ? "/workbench/repairs/preview" : "/workbench/repairs/apply", {
      method: "POST",
      body: JSON.stringify({ candidateIds, dryRun }),
    });
  // Audit W8: apply sends exactly the ids the operator previewed; a changed candidate set (a
  // refetch, another tab's repair) discards the preview and the confirmation.
  const preview = useMutation({
    mutationFn: (candidateIds: readonly string[]) => run(candidateIds, true),
  });
  const previewedIds = preview.isSuccess ? preview.variables : undefined;
  const previewCurrent =
    previewedIds !== undefined && safeIdsSignature(previewedIds) === safeSignature;
  const apply = useMutation({
    mutationFn: (candidateIds: readonly string[]) => run(candidateIds, false),
    onSuccess: () => {
      setConfirmed(false);
      preview.reset();
      void qc.invalidateQueries({ queryKey: ["fix-it"] });
    },
  });
  const resetPreview = preview.reset;
  useEffect(() => {
    setConfirmed(false);
    resetPreview();
  }, [safeSignature, resetPreview]);
  if (!admin) return null;
  const counts = report.data;
  const reviewItems = [
    {
      label: t("fixItWizard.workbenchRepairsThatNeedA"),
      count: review.length,
      href: "/workbench",
      hash: "workbench-repairs",
    },
    {
      label: t("fixItWizard.filesOnDiskThatNo"),
      count: counts?.unknownFileCount ?? 0,
      href: "/workbench",
    },
    {
      label: t("fixItWizard.fileRecordsWhoseFileIs"),
      count: counts?.staleFileRecordCount ?? 0,
      href: "#studio-integrity",
    },
    {
      label: t("fixItWizard.brokenHardlinks"),
      count: counts?.brokenHardlinkCount ?? 0,
      href: "#studio-integrity",
    },
    {
      label: t("fixItWizard.namesThatDifferOnlyBy"),
      count: counts?.caseFoldCollisionCount ?? 0,
      href: "#studio-integrity",
    },
  ].filter((item) => item.count > 0);
  const loadError = repairs.error ?? report.error;
  const actionError = preview.error ?? apply.error;
  return (
    <details
      className="mt-3 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("fixItWizard.fixItForMe")}</summary>
      <div className="mt-2 grid gap-3 text-ui">
        <ol className="grid gap-1 text-ink-3">
          <li>{t("fixItWizard.1ScanWhatTheLast")}</li>
          <li>{t("fixItWizard.2PreviewADryRun")}</li>
          <li>{t("fixItWizard.3ApplyTheSameRepairs")}</li>
        </ol>
        {(repairs.isPending || report.isPending) && open && <p role="status">{t("fixItWizard.scanning")}</p>}
        {loadError && <p role="alert">{t("fixItWizard.couldNotLoadFindings", { message: loadError.message })}</p>}
        {repairs.data && (
          <section aria-label={t("fixItWizard.safeRepairs")} className="grid gap-2">
            <h4 className="font-semibold">{t("fixItWizard.safeToFixAutomatically", { length: safe.length })}</h4>
            {safe.length === 0 ? (
              <p className="text-ink-3">{t("fixItWizard.nothingToRepairAutomatically")}</p>
            ) : (
              <>
                <ul className="grid max-h-48 gap-0.5 overflow-auto text-meta">
                  {safe.slice(0, 50).map((candidate) => (
                    <li key={candidate.id} className="break-words">
                      <span className="font-medium">{candidate.title}</span>
                      <span className="text-ink-3"> · {candidate.detail}</span>
                    </li>
                  ))}
                  {safe.length > 50 && <li className="text-ink-3">{t("fixItWizard.andMore", { length: safe.length - 50 })}</li>}
                </ul>
                <div className="flex flex-wrap gap-2">
                  <Button
                    onClick={() => preview.mutate(safeIds)}
                    disabled={preview.isPending || apply.isPending}
                  >
                    {preview.isPending ? t("fixItWizard.previewing") : t("fixItWizard.preview")}
                  </Button>
                </div>
                {preview.data && previewCurrent && (
                  <div className="grid gap-2 rounded-control border border-rule p-2">
                    <p role="status">{t("fixItWizard.dryRunOfRepairsWould", { planned: preview.data.planned, requested: preview.data.requested })}</p>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(event) => setConfirmed(event.target.checked)}
                      />{t("fixItWizard.iReviewedThePreview")}</label>
                    <div>
                      <Button
                        variant="primary"
                        disabled={!confirmed || apply.isPending || !previewedIds}
                        onClick={() => {
                          if (previewedIds && previewCurrent) apply.mutate(previewedIds);
                        }}
                      >
                        {apply.isPending ? t("fixItWizard.applying") : t("fixItWizard.applyRepairs", { planned: preview.data.planned })}
                      </Button>
                    </div>
                  </div>
                )}
                {apply.data && (
                  <p role="status" className="text-success">{t("fixItWizard.appliedRepairs", { applied: apply.data.applied })}</p>
                )}
                {actionError && <p role="alert">{actionError.message}</p>}
              </>
            )}
          </section>
        )}
        {repairs.data && report.data && (
          <section aria-label={t("fixItWizard.needsReview")} className="grid gap-1">
            <h4 className="font-semibold">{t("fixItWizard.needsYourReview")}</h4>
            {reviewItems.length === 0 ? (
              <p className="text-ink-3">
                {report.data.scannedAt
                  ? t("fixItWizard.nothingWaitingForReview")
                  : t("fixItWizard.runAnIntegrityScanFirst")}
              </p>
            ) : (
              <ul className="grid gap-0.5">
                {reviewItems.map((item) => (
                  <li key={item.label}>
                    {item.href.startsWith("#") ? (
                      <a className="underline" href={item.href}>
                        {item.label}
                      </a>
                    ) : (
                      <Link className="underline" to="/workbench" {...(item.hash ? { hash: item.hash } : {})}>
                        {item.label}
                      </Link>
                    )}{" "}
                    <span className="text-ink-3">· {item.count}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </details>
  );
}
