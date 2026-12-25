import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import { SONARR_PROVIDER_REVIEW_LIMIT } from "../lib/sonarr-provider-review.js";
import {
  collectSonarrBulkSelection,
  heldSonarrReportPreview,
  reviewOperationAllows,
  verifiedSonarrReportPreview,
  type SonarrReportApply,
  type SonarrReportOperation,
  type SonarrReportPreview,
} from "../lib/sonarr-report-review.js";
import { t } from "../i18n/messages.js";
import { SonarrProviderReviewList } from "./RadarrLinksRules.js";
import { readSonarrHolds, SonarrReportHolds } from "./SonarrReportHolds.js";
import { Button, ChoiceInput, SelectInput, TextInput } from "./ui/index.js";

const route = "/migration/sonarr/links-rules";
const actions = ["link", "retain", "rebind", "release", "accept", "detach", "metadata"] as const;
const actionLabel = {
  link: "migrationPage.scopedSonarrProviderLinkPaths",
  retain: "migrationPage.scopedSonarrProviderRetainPaths",
  rebind: "migrationPage.scopedSonarrProviderRebindPaths",
  release: "migrationPage.scopedSonarrProviderReleasePaths",
  accept: "migrationPage.scopedSonarrProviderAcceptPaths",
  detach: "migrationPage.scopedSonarrProviderDetachPaths",
  metadata: "migrationPage.scopedSonarrMetadataMode",
} as const;

export function SonarrReportReview({ reportId, url, reasons, total, label }: {
  reportId: string;
  url: string;
  reasons: [string, number][];
  total: number;
  label: (reason: string) => string;
}) {
  const cache = useQueryClient();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [mode, setMode] = useState<"provider" | "metadata">("provider");
  const [selected, setSelected] = useState<Map<string, SonarrReportOperation>>(() => new Map());
  const [preview, setPreview] = useState<SonarrReportPreview | null>(null);
  const [held, setHeld] = useState<SonarrReportPreview["held"]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [applied, setApplied] = useState<SonarrReportApply | null>(null);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<"preview" | "mismatch" | "apply" | "conflict" | null>(null);
  const [problemDetail, setProblemDetail] = useState("");
  const [bulkReason, setBulkReason] = useState("");
  const [bulkOperation, setBulkOperation] = useState<SonarrReportOperation | "">("");
  const [bulkSeries, setBulkSeries] = useState("");
  const [bulkNote, setBulkNote] = useState<{ added: number; more: boolean } | null>(null);
  const bulkReasons = reasons.filter(([reason]) => actions.some((action) =>
    (mode === "metadata") === (action === "metadata") && reviewOperationAllows(action, reason)));
  const bulkActions = actions.filter((action) => bulkReason !== "" &&
    (mode === "metadata") === (action === "metadata") && reviewOperationAllows(action, bulkReason));
  const clearReview = () => {
    setPreview(null);
    setHeld([]);
    setConfirmed(false);
    setApplied(null);
    setProblem(null);
    setProblemDetail("");
  };

  function select(path: string, operation?: SonarrReportOperation) {
    if (request.current || (operation && selected.size >= SONARR_PROVIDER_REVIEW_LIMIT && !selected.has(path))) return;
    const next = new Map(selected);
    if (operation) next.set(path, operation);
    else next.delete(path);
    setSelected(next);
    clearReview();
  }

  async function selectBulk() {
    if (request.current || !bulkReason || !bulkOperation) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setProblem(null);
    try {
      const { paths, more } = await collectSonarrBulkSelection(
        (after) => readSonarrHolds(reportId, after, bulkReason, controller.signal),
        { reason: bulkReason, operation: bulkOperation, series: bulkSeries,
          room: SONARR_PROVIDER_REVIEW_LIMIT - selected.size, selected: new Set(selected.keys()) });
      if (controller.signal.aborted) return;
      const next = new Map(selected);
      for (const path of paths) next.set(path, bulkOperation);
      setSelected(next);
      clearReview();
      setBulkNote({ added: paths.length, more });
    } catch {
      if (!controller.signal.aborted) setProblem("preview");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function dropHeld() {
    if (request.current || !held.length) return;
    const next = new Map(selected);
    for (const { path } of held) next.delete(path);
    setSelected(next);
    clearReview();
  }

  async function submit(event: FormEvent<HTMLFormElement>, stage: "preview" | "apply") {
    event.preventDefault();
    if (request.current || !selected.size || (stage === "apply" && (!preview || !confirmed || applied))) return;
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get("sonarr-report-api-key") ?? "").trim();
    form.reset();
    if (!apiKey) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setProblem(null);
    setProblemDetail("");
    try {
      if (stage === "preview") {
        clearReview();
        const selection = Array.from(selected, ([path, operation]) => ({ path, operation }));
        const review = await api<unknown>(route + "/preview", {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify(mode === "metadata" ? {
            url, apiKey, refreshMetadataPaths: [...selected.keys()], verifyMetadataWithProvider: true,
          } : {
            url, apiKey, providerReview: selection.map(({ path, operation }) => ({ path, disposition: operation })),
          }),
        });
        if (controller.signal.aborted) return;
        if (verifiedSonarrReportPreview(review, selection)) setPreview(review);
        else {
          setHeld(heldSonarrReportPreview(review));
          setProblem("mismatch");
        }
      } else if (preview) {
        setConfirmed(false);
        const receipt = await api<SonarrReportApply>(route + "/apply", {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({ reportId: preview.reportId, apiKey }),
        });
        if (controller.signal.aborted) return;
        if (receipt.reportId !== preview.reportId || typeof receipt.backup !== "string" || !receipt.backup)
          throw new Error(t("migration.files.sonarrReviewApplyFailed"));
        setApplied(receipt);
        setSelected(new Map());
        void cache.invalidateQueries({ queryKey: ["migration-reports"] });
        void cache.invalidateQueries({ queryKey: ["series"] });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setPreview(null);
        const conflict = error instanceof ApiRequestError && error.status === 409 && error.definitiveRefusal;
        setProblem(conflict ? "conflict" : stage);
        if (conflict) setProblemDetail(error.message.replaceAll(apiKey, "…"));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <section className="mt-4 space-y-3 text-ui" aria-label={t("migration.files.sonarrReviewTitle")}>
      <p className="font-medium">{t("migration.files.sonarrReviewTitle")}</p>
      <p className="text-ink-2">{t("migration.files.sonarrReviewSource", { url })}</p>
      <label className="flex flex-wrap items-center gap-2">
        {t("migrationPage.scopedSonarrOperation")}
        <SelectInput aria-label={t("migrationPage.scopedSonarrOperation")} value={mode} disabled={pending} onChange={(event) => {
          if (request.current) return;
          setMode(event.currentTarget.value === "metadata" ? "metadata" : "provider");
          setSelected(new Map());
          clearReview();
        }}>
          <option value="provider">{t("migrationPage.scopedSonarrProviderMode")}</option>
          <option value="metadata">{t("migrationPage.scopedSonarrMetadataMode")}</option>
        </SelectInput>
      </label>
      <p className="text-ink-2">{t(mode === "metadata"
        ? "migration.files.sonarrReviewMetadataHint" : "migration.files.sonarrReviewProviderHint")}</p>
      {bulkReasons.length > 0 && (
        <fieldset className="space-y-2 rounded-control border border-rule p-2">
          <legend>{t("migration.files.sonarrBulkTitle")}</legend>
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-0">
              {t("migration.files.sonarrBulkReason")}
              <SelectInput className="mt-1 block max-w-full" value={bulkReason} disabled={pending}
                onChange={(event) => { setBulkReason(event.currentTarget.value); setBulkOperation(""); setBulkNote(null); }}>
                <option value="">{t("migration.files.sonarrReviewChoose")}</option>
                {bulkReasons.map(([reason, count]) => <option key={reason} value={reason}>{label(reason)} ({count})</option>)}
              </SelectInput>
            </label>
            <label className="min-w-0">
              {t("migrationPage.scopedSonarrOperation")}
              <SelectInput className="mt-1 block max-w-full" value={bulkOperation} disabled={pending || !bulkActions.length}
                onChange={(event) => setBulkOperation(bulkActions.find((action) => action === event.currentTarget.value) ?? "")}>
                <option value="">{t("migration.files.sonarrReviewChoose")}</option>
                {bulkActions.map((action) => <option value={action} key={action}>{t(actionLabel[action])}</option>)}
              </SelectInput>
            </label>
            <label className="min-w-0">
              {t("migration.files.sonarrBulkSeries")}
              <TextInput className="mt-1 block max-w-full" value={bulkSeries} maxLength={300} disabled={pending}
                onChange={(event) => setBulkSeries(event.currentTarget.value)} />
            </label>
            <Button type="button" variant="secondary" onClick={() => void selectBulk()}
              disabled={pending || !bulkReason || !bulkOperation || selected.size >= SONARR_PROVIDER_REVIEW_LIMIT}>
              {t("migration.files.sonarrBulkSelect", { max: SONARR_PROVIDER_REVIEW_LIMIT })}
            </Button>
          </div>
          <p className="text-meta text-ink-2">{t("migration.files.sonarrBulkHint")}</p>
          {bulkNote && <p role="status">{t(bulkNote.more ? "migration.files.sonarrBulkAddedMore" : "migration.files.sonarrBulkAdded",
            { count: bulkNote.added })}</p>}
        </fieldset>
      )}
      <SonarrReportHolds reportId={reportId} reasons={reasons} total={total} label={label}
        selection={({ donorPath, reason }) => {
          const options = actions.filter((action) => (mode === "metadata") === (action === "metadata") &&
            reviewOperationAllows(action, reason));
          if (!options.length || !donorPath || donorPath.length > 4096) return null;
          return (
            <SelectInput className="mt-1 max-w-full" value={selected.get(donorPath) ?? ""}
              aria-label={t("migration.files.sonarrReviewPath", { path: donorPath })}
              disabled={pending || (!selected.has(donorPath) && selected.size === SONARR_PROVIDER_REVIEW_LIMIT)}
              onChange={(event) => select(donorPath, options.find((option) => option === event.currentTarget.value))}
            >
              <option value="">{t("migration.files.sonarrReviewChoose")}</option>
              {options.map((action) => <option value={action} key={action}>{t(actionLabel[action])}</option>)}
            </SelectInput>
          );
        }} />
      <p role="status">{t("migration.files.sonarrReviewSelected", { count: selected.size, max: SONARR_PROVIDER_REVIEW_LIMIT })}</p>
      {selected.size > 0 && (
        <ul className="max-h-48 divide-y divide-rule overflow-auto">
          {[...selected].map(([path, operation]) => <li className="flex flex-wrap items-center gap-2 py-1" key={path}>
            <span className="min-w-0 break-all">{t(actionLabel[operation])} · {path}</span>
            <Button type="button" disabled={pending} variant="secondary" onClick={() => select(path)}
              aria-label={t("migration.files.sonarrReviewRemove", { path })}>{t("migration.files.sonarrReviewRemoveShort")}</Button>
          </li>)}
        </ul>
      )}
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void submit(event, "preview")}>
        <label className="min-w-0">
          {t("migrationPage.scopedSonarrKey")}
          <TextInput className="mt-1 block max-w-full" type="password" autoComplete="off"
            name="sonarr-report-api-key" maxLength={512} required disabled={pending || !selected.size} />
        </label>
        <Button type="submit" disabled={pending || !selected.size}>{t(mode === "metadata"
          ? "migrationPage.scopedSonarrMetadataPreview" : "migrationPage.scopedSonarrProviderPreview")}</Button>
      </form>
      {pending && <p role="status">{t("common.loading")}</p>}
      {problem && <p role="alert" className="text-danger">
        {t(({ preview: "migration.files.sonarrReviewPreviewFailed", mismatch: "migration.files.sonarrReviewMismatch",
          apply: "migration.files.sonarrReviewApplyFailed", conflict: "migration.files.sonarrReviewStale" } as const)[problem])}
        {problemDetail && <span className="block break-words">{problemDetail}</span>}
      </p>}
      {held.length > 0 && <>
        <ul className="max-h-48 overflow-auto">
          {held.map(({ path, reason, detail }, index) => <li className="break-all" key={path + index}>
            {path} · {label(reason)}{detail && <span className="block text-meta text-ink-2">{detail}</span>}
          </li>)}
        </ul>
        <Button type="button" variant="secondary" disabled={pending} onClick={dropHeld}>
          {t("migration.files.sonarrReviewDropHeld", { count: held.length })}
        </Button>
      </>}
      {preview && (
        <>
          {preview.providerReviewed && <SonarrProviderReviewList rows={preview.providerReviewed} />}
          {preview.metadataRefreshes && <ul className="max-h-72 overflow-auto">
            {preview.metadataRefreshes.map(({ path, title, before, after }) => (
              <li className="break-all" key={path}>{title} · {path} · {t("migrationPage.scopedSonarrMetadataWitness", {
                beforeSize: formatNumber(before.sizeBytes), afterSize: formatNumber(after.sizeBytes),
                beforeInode: before.inode ?? "—", afterInode: after.inode ?? "—",
              })}</li>
            ))}
          </ul>}
          {!applied && (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void submit(event, "apply")}>
              <label className="flex basis-full items-center gap-2">
                <ChoiceInput type="checkbox" checked={confirmed} disabled={pending}
                  onChange={(event) => setConfirmed(event.currentTarget.checked)} />
                {t("migration.files.sonarrReviewConfirm", { count: selected.size })}
              </label>
              <label className="min-w-0">
                {t("migrationPage.reEnterApiKey")}
                <TextInput className="mt-1 block max-w-full" type="password" autoComplete="off"
                  name="sonarr-report-api-key" maxLength={512} required disabled={pending || !confirmed} />
              </label>
              <Button type="submit" disabled={pending || !confirmed}>{t(mode === "metadata"
                ? "migrationPage.scopedSonarrMetadataApply" : "migrationPage.scopedSonarrProviderApply")}</Button>
            </form>
          )}
        </>
      )}
      {applied && <p role="status" className="text-success">
        {mode === "metadata"
          ? t("migrationPage.scopedSonarrMetadataApplied", { count: applied.assetsRefreshed ?? 0, backup: applied.backup })
          : t("migrationPage.scopedSonarrProviderApplied", {
              links: applied.linksCreated, retained: applied.retainedConfirmed ?? 0, aliases: applied.aliasesVerified ?? 0,
              episodes: applied.episodesCreated, backup: applied.backup,
            })}
        {Boolean(applied.linksRebound) && " " + t("migrationPage.scopedSonarrProviderRebound", { count: applied.linksRebound ?? 0 })}
        {Boolean(applied.decisionsRecorded) && " " + t("migrationPage.scopedSonarrProviderDecided", { count: applied.decisionsRecorded ?? 0 })}
      </p>}
    </section>
  );
}
