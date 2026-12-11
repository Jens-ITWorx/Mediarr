import { Link } from "@tanstack/react-router";
import { statusLabel } from "../lib/status-catalog.js";
import { useState, type ChangeEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { Button, SectionLabel, StateChip, Toggle } from "./ui/index.js";
import { t, type MessageKey } from "../i18n/messages.js";
import {
  backupFileName,
  CONFIG_EXPORT_CATEGORIES,
  exportSelectionWarning,
  selectConfigBundle,
  type ConfigExportCategory,
} from "../lib/config-export-categories.js";

const CATEGORY_LABEL: Record<ConfigExportCategory, MessageKey> = {
  qualityProfiles: "st125.qualityProfiles",
  customFormats: "st125.customFormats",
  delayProfile: "st125.delayProfile",
  naming: "st125.naming",
  indexers: "st125.indexers",
  downloadClients: "st125.downloadClients",
};
import { confirmAction } from "./ConfirmHost.js";
import { ConfigYamlExport } from "./ConfigYamlExport.js";

type Effect = "create" | "unchanged" | "keep_existing" | "update" | "conflict";
interface Preview {
  version: 1;
  items: {
    kind: string;
    name: string;
    effect: Effect;
    changedFields: string[];
    note: string | null;
  }[];
  counts: Record<Effect, number>;
  unresolvedSecrets: string[];
  unsupported: { area: string; name: string; reason: string }[];
  digest: string;
}

const EFFECT_LABEL: Record<Effect, string> = {
  get create() { return t("configTransfer.willBeCreated"); },
  get update() { return t("configTransfer.willBeUpdated"); },
  get unchanged() { return t("configTransfer.alreadyIdentical"); },
  get keep_existing() { return t("configTransfer.existingEntryKept"); },
  get conflict() { return t("configTransfer.conflict"); },
};
const EFFECT_TONE: Record<Effect, "success" | "warning" | "danger" | "neutral" | "info"> = {
  create: "success",
  update: "warning",
  unchanged: "neutral",
  keep_existing: "info",
  conflict: "danger",
};

/** Whether a previewed bundle can be applied as reviewed. */
export function canApplyPreview(preview: Preview | undefined): boolean {
  return (
    !!preview && preview.counts.conflict === 0 && preview.counts.create + preview.counts.update > 0
  );
}

const message = (error: unknown, fallback: string) =>
  error instanceof ApiRequestError ? error.message : fallback;

/** Configuration export (secrets as references) and reviewed import with a per-item preview. */
export function ConfigTransfer() {
  const [bundle, setBundle] = useState<Record<string, unknown> | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  // ST125: export only the ticked categories (all by default)
  const [categories, setCategories] = useState<ReadonlySet<ConfigExportCategory>>(
    () => new Set(CONFIG_EXPORT_CATEGORIES)
  );
  const exportWarning = exportSelectionWarning(categories);
  const exportBundle = useMutation({
    mutationFn: () => api<Record<string, unknown>>("/config/export", { method: "POST" }),
    onSuccess: (full) => {
      const data = selectConfigBundle(full, categories);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `mediarr-config-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
    },
  });
  const preview = useMutation({
    mutationFn: (value: Record<string, unknown>) =>
      api<Preview>("/config/import/preview", {
        method: "POST",
        body: JSON.stringify({ bundle: value }),
      }),
  });
  const apply = useMutation({
    mutationFn: (input: { bundle: Record<string, unknown>; digest: string }) =>
      api<{ backupPath?: string; result: { created: number; merged: number; skipped: number; failed: unknown[] } }>(
        "/config/import",
        {
          method: "POST",
          body: JSON.stringify({ bundle: input.bundle, expectedPreviewDigest: input.digest }),
        }
      ),
  });
  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    setFileError(null);
    setBundle(null);
    preview.reset();
    apply.reset();
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setFileError(t("configTransfer.theFileIsLargerThan"));
      return;
    }
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error(t("residual.not_an_object_7ea2f3"));
      setBundle(parsed as Record<string, unknown>);
      preview.mutate(parsed as Record<string, unknown>);
    } catch {
      setFileError(t("configTransfer.theFileIsNotValid"));
    }
  };
  const data = preview.data;
  return (
    <section id="config-transfer" className="mt-8 scroll-mt-6">
      <SectionLabel>{t("configTransfer.configurationExportAndImport")}</SectionLabel>
      <p className="py-1 text-ui text-ink-3">{t("configTransfer.qualityProfilesCustomFormatsNaming")}</p>
      <fieldset className="mt-2">
        <legend className="text-meta text-ink-2">{t("st125.legend")}</legend>
        <div className="mt-1 flex flex-wrap gap-x-5 gap-y-2">
          {CONFIG_EXPORT_CATEGORIES.map((category) => (
            <Toggle
              key={category}
              id={`config-export-${category}`}
              label={t(CATEGORY_LABEL[category])}
              checked={categories.has(category)}
              onChange={(checked) =>
                setCategories((current) => {
                  const next = new Set(current);
                  if (checked) next.add(category);
                  else next.delete(category);
                  return next;
                })
              }
            />
          ))}
        </div>
        {exportWarning && <p className="mt-1 text-meta text-warning">{t("st125.profilesWithoutFormats")}</p>}
      </fieldset>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Button onClick={() => exportBundle.mutate()} disabled={exportBundle.isPending || categories.size === 0}>
          {exportBundle.isPending ? t("configTransfer.exporting") : t("configTransfer.exportConfiguration")}
        </Button>
        <label className="text-ui text-ink-2">
          <span className="mr-2">{t("configTransfer.importFile")}</span>
          <input
            type="file"
            accept="application/json,.json"
            onChange={(event) => void onFile(event)}
            aria-label={t("configTransfer.configurationFileToImport")}
            className="text-meta"
          />
        </label>
      </div>
      {/* FE085: the same export as readable YAML, compared with an earlier YAML export */}
      <ConfigYamlExport categories={categories} />
      {exportBundle.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">
          {message(exportBundle.error, t("residual.the_export_failed_e818cd"))}
        </p>
      )}
      {fileError && (
        <p role="alert" className="mt-2 text-ui text-danger">
          {fileError}
        </p>
      )}
      {preview.isPending && <p role="status">{t("configTransfer.previewingTheImport")}</p>}
      {preview.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">
          {message(preview.error, t("residual.the_preview_failed_26c3a7"))}
        </p>
      )}
      {data && (
        <div className="mt-3 rounded-control border border-rule p-3 text-ui">
          <p role="status" className="text-ink">
            {(Boolean(data.counts.conflict === 1) ? t("configTransfer.toCreateToUpdateIdentical", { create: data.counts.create, update: data.counts.update, unchanged: data.counts.unchanged, keep_existing: data.counts.keep_existing, conflict: data.counts.conflict }) : t("configTransfer.toCreateToUpdateIdentical2", { create: data.counts.create, update: data.counts.update, unchanged: data.counts.unchanged, keep_existing: data.counts.keep_existing, conflict: data.counts.conflict }))}
          </p>
          <ul className="mt-2 divide-y divide-rule">
            {data.items.map((item) => (
              <li
                key={`${item.kind}:${item.name}`}
                className="flex flex-wrap items-start gap-2 py-1.5"
              >
                <StateChip tone={EFFECT_TONE[item.effect]}>{EFFECT_LABEL[item.effect]}</StateChip>
                <span className="text-meta text-ink-3">{statusLabel(item.kind)}</span>
                <span className="break-all text-ink">{item.name}</span>
                {item.changedFields.length > 0 && (
                  <span className="text-meta text-ink-3">{t("configTransfer.differsIn", { changedFields: item.changedFields.join(", ") })}
                  </span>
                )}
                {item.note && <span className="w-full text-meta text-ink-2">{item.note}</span>}
              </li>
            ))}
          </ul>
          {data.unresolvedSecrets.length > 0 && (
            <p className="mt-2 text-ink-2">
              {t("configTransfer.credentialReferenceSDoNot", { length: data.unresolvedSecrets.length })}</p>
          )}
          {data.unsupported
            .filter((entry) => entry.area !== "secret")
            .map((entry) => (
              <p key={`${entry.area}:${entry.name}`} className="mt-1 text-ink-2">
                {entry.reason}
              </p>
            ))}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              disabled={!bundle || !canApplyPreview(data) || apply.isPending || apply.isSuccess}
              onClick={async () => {
                if (bundle && (await confirmAction(t("configTransfer.applyThisConfigurationImportA"))))
                  apply.mutate({ bundle, digest: data.digest });
              }}
            >
              {apply.isPending ? t("configTransfer.importing") : t("configTransfer.applyImport")}
            </Button>
            {data.counts.conflict > 0 && (
              <span className="text-ink-2">{t("configTransfer.resolveTheConflictsBeforeImporting")}</span>
            )}
          </div>
          {apply.isError && (
            <p role="alert" className="mt-2 text-danger">
              {message(apply.error, t("residual.the_import_failed_dc5912"))}
            </p>
          )}
          {apply.isSuccess && (
            <p role="status" className="mt-2 text-success">{t("configTransfer.importedCreatedUpdatedKept", { created: apply.data.result.created, merged: apply.data.result.merged, skipped: apply.data.result.skipped, value: apply.data.result.failed.length ? t("residual.value0_failed_375bc5", { value0: apply.data.result.failed.length }) : "" })}</p>
          )}
          {apply.isSuccess && (
            // ST109: the restore point taken just before this import, and where to restore it
            <p className="mt-1 text-meta text-ink-2">
              {backupFileName(apply.data.backupPath)
                ? t("st109.restorePoint", { name: backupFileName(apply.data.backupPath) ?? "" })
                : t("st109.restorePointUnknown")}{" "}
              <Link className="text-accent underline underline-offset-2" to="/system" hash="backup-restore">
                {t("st109.restoreLink")}
              </Link>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
