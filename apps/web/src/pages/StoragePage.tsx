import { WatchedDownsizePanel } from "../components/WatchedDownsizePanel.js";
import type { StorageProbeResponse as Probe, StoragePairDiagnosisResponse as Diagnosis } from "@mediarr/contracts/storage-topology";
import { type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import {
  Button,
  PageHeader,
  LedgerRow,
  ReelMeter,
  SectionLabel,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { RepresentationRetentionPanel } from "../components/RepresentationRetentionPanel.js";
import { DomainRetentionPolicies } from "../components/RepresentationUnitLifecycle.js";
import { RepresentationSlotPolicies } from "../components/RepresentationSlotPolicies.js";
import { StorageBudgetPanel } from "../components/StorageBudgetPanel.js";
import { RecycleAutoPurgePanel } from "../components/RecycleAutoPurgePanel.js";
import { RecycleBinCard } from "../components/RecycleBinCard.js";
import { IntegrityDuplicateRemediationCenter } from "../components/IntegrityDuplicateRemediationCenter.js";
import { UnmonitorDeletedPanel } from "../components/UnmonitorDeletedPanel.js";
import { StorageInsightsPanel } from "../components/StorageInsightsPanel.js";
import { UpscaleSuspectsPanel } from "../components/UpscaleSuspectsPanel.js";
import { TdarrSavingsPanel } from "../components/TdarrSavingsPanel.js";
import { CacheResidencyPanel } from "../components/CacheResidencyPanel.js";
import { RootFolderCards } from "../components/RootFolderCards.js";

/** Storage Topology Doctor (G01/G06): empirical probes + pair diagnosis, plain-language fixes. */
export function StoragePage() {
  const probe = useMutation({
    mutationFn: (path: string) => api<Probe>(`/storage/probe?path=${encodeURIComponent(path)}`),
  });
  const diagnose = useMutation({
    mutationFn: (pair: { source: string; target: string }) =>
      api<Diagnosis>(
        `/storage/diagnose-pair?source=${encodeURIComponent(pair.source)}&target=${encodeURIComponent(pair.target)}`
      ),
  });

  const boolChip = (ok: boolean, okText: string, badText: string) =>
    ok ? (
      <StateChip tone="success">{okText}</StateChip>
    ) : (
      <StateChip tone="danger">{badText}</StateChip>
    );

  return (
    <div className="mx-auto min-w-0 max-w-[1600px] px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("storagePage.systemTopology")}
        title={t("storage.title")}
        subtitle={t("storagePage.inspectFilesystemAccessCapacityAnd")}
      />
      <div className="mt-3">
        <RootFolderCards />
      </div>
      <div className="mt-3 grid items-start gap-3 xl:grid-cols-2">
        <section
          id="root-folders"
          className="min-w-0 scroll-mt-6 rounded-panel border border-rule bg-raised p-3"
        >
          <SectionLabel>{t("storage.probe")}</SectionLabel>
          <form
            onSubmit={(e: FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              const path = String(new FormData(e.currentTarget).get("path") ?? "").trim();
              if (path) probe.mutate(path);
            }}
            // MA122: on a phone the fields stack and the button spans the width under them
            className="flex flex-col gap-2 py-3 sm:flex-row sm:flex-wrap"
          >
            <TextInput
              name="path"
              aria-label={t("storage.probe.path")}
              placeholder="/data"
              className="min-w-0 max-w-full sm:flex-1"
            />
            <Button className="max-sm:w-full" type="submit" variant="primary" aria-busy={probe.isPending} disabled={probe.isPending}>
              {t("storage.probe.run") + (probe.isPending ? ` · ${t("common.loading")}` : "")}
            </Button>
          </form>

          {probe.isError && <p role="alert" className="mt-2 text-ui text-danger">{probe.error.message || t("settings.error.request")}</p>}
          {probe.data && (
            <div className="mt-2">
              <LedgerRow
                state={boolChip(probe.data.exists, t("storage.exists"), t("storage.missing"))}
              >
                <span className="break-all font-mono text-ui">{probe.data.path}</span>
                {probe.data.filesystemType && (
                  <span className="ml-2 text-meta text-ink-3">
                    {probe.data.filesystemType}
                  </span>
                )}
              </LedgerRow>
              {probe.data.exists && (
                <>
                  <LedgerRow
                    state={boolChip(
                      probe.data.writable,
                      t("storage.writable"),
                      t("storage.notWritable")
                    )}
                  >
                    <span className="text-ui text-ink-2">{t("storage.access")}</span>
                  </LedgerRow>
                  <LedgerRow
                    state={probe.data.writable ? boolChip(
                      probe.data.supportsHardlink,
                      t("storage.hardlinkOk"),
                      t("storage.hardlinkNo")
                    ) : <StateChip tone="neutral">{t("storage.notTested")}</StateChip>}
                  >
                    <span className="text-ui text-ink-2">{t("storage.hardlinks")}</span>
                  </LedgerRow>
                  {probe.data.supportsSymlink != null && (
                    <LedgerRow
                      state={
                        <StateChip tone={probe.data.supportsSymlink ? "success" : "neutral"}>
                          {t(probe.data.supportsSymlink ? "storage.symlinkOk" : "storage.symlinkNo")}
                        </StateChip>
                      }
                    >
                      <span className="text-ui text-ink-2">{t("storage.symlinks")}</span>
                    </LedgerRow>
                  )}
                  <LedgerRow
                    state={
                      probe.data.caseSensitive == null ? (
                        <StateChip tone="neutral">{t("storage.notTested")}</StateChip>
                      ) : probe.data.caseSensitive ? (
                        <StateChip tone="success">{t("storage.caseSensitive")}</StateChip>
                      ) : (
                        <StateChip tone="warning">{t("storage.caseInsensitive")}</StateChip>
                      )
                    }
                  >
                    <span className="text-ui text-ink-2">{t("storage.caseHandling")}</span>
                  </LedgerRow>
                  {probe.data.freeBytes != null && probe.data.totalBytes != null && (
                    <LedgerRow
                      metrics={`${formatBytes(probe.data.totalBytes - probe.data.freeBytes)} / ${formatBytes(probe.data.totalBytes)}`}
                    >
                      <div className="flex items-center gap-3">
                        <span className="text-ui text-ink-2">{t("storage.capacity")}</span>
                        <ReelMeter
                          value={
                            (probe.data.totalBytes - probe.data.freeBytes) / probe.data.totalBytes
                          }
                          tone={
                            (probe.data.totalBytes - probe.data.freeBytes) / probe.data.totalBytes >
                            0.85
                              ? "warning"
                              : "accent"
                          }
                          label={t("storage.capacity")}
                        />
                      </div>
                    </LedgerRow>
                  )}
                </>
              )}
              {probe.data.warnings.map((w) => (
                <p
                  key={w}
                  className="mt-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui"
                >
                  {w}
                </p>
              ))}
            </div>
          )}
        </section>

        <section className="min-w-0 rounded-panel border border-rule bg-raised p-3">
          <SectionLabel>{t("storage.pair")}</SectionLabel>
          <p className="py-1 text-ui text-ink-3">{t("storage.pair.hint")}</p>
          <form
            onSubmit={(e: FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              const source = String(data.get("source") ?? "").trim();
              const target = String(data.get("target") ?? "").trim();
              if (source && target) diagnose.mutate({ source, target });
            }}
            // MA122: on a phone the fields stack and the button spans the width under them
            className="flex flex-col gap-2 py-3 sm:flex-row sm:flex-wrap"
          >
            <TextInput
              name="source"
              aria-label={t("storage.pair.source")}
              placeholder={t("storage.pair.source")}
              className="min-w-0 w-full sm:w-64"
            />
            <TextInput
              name="target"
              aria-label={t("storage.pair.target")}
              placeholder={t("storage.pair.target")}
              className="min-w-0 w-full sm:w-64"
            />
            <Button className="max-sm:w-full" type="submit" variant="primary" aria-busy={diagnose.isPending} disabled={diagnose.isPending}>
              {t("storage.pair.run") + (diagnose.isPending ? ` · ${t("common.loading")}` : "")}
            </Button>
          </form>

          {diagnose.isError && <p role="alert" className="mt-2 text-ui text-danger">{diagnose.error.message || t("settings.error.request")}</p>}
          {diagnose.data && (
            <div>
              <LedgerRow
                state={
                  diagnose.data.strategyAvailable === false ? (
                    <StateChip tone="neutral">{t("storage.pair.unavailable")}</StateChip>
                  ) : diagnose.data.recommendedStrategy === "reflink" ? (
                    <StateChip tone="success">{t("storage.pair.reflink")}</StateChip>
                  ) : diagnose.data.recommendedStrategy === "hardlink" ? (
                    <StateChip tone="success">{t("storage.pair.hardlink")}</StateChip>
                  ) : (
                    <StateChip tone="warning">{t("storage.pair.copy")}</StateChip>
                  )
                }
                metrics={diagnose.data.strategyAvailable === false ? undefined : diagnose.data.recommendedStrategy.toUpperCase()}
              >
                <span className="text-ui">
                  {diagnose.data.sameDevice
                    ? t("storage.pair.sameDevice")
                    : t("storage.pair.crossDevice")}
                </span>
              </LedgerRow>
              {diagnose.data.strategyAvailable === false && <p role="status">{t("storage.pair.unavailableHint")}</p>}
              {diagnose.data.strategyAvailable && (!diagnose.data.hardlinkTested || !diagnose.data.reflinkTested) &&
                <p role="status">{t("storage.pair.untestedHint")}</p>}
              {diagnose.data.warnings.map((w) => (
                <p
                  key={w}
                  className="mt-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui"
                >
                  {w}
                </p>
              ))}
            </div>
          )}
        </section>
      </div>
      <StorageInsightsPanel />
      {/* FE064 / FE104: 4K files with signs of upscaling, and what Tdarr saves (both on request) */}
      <UpscaleSuspectsPanel />
      <TdarrSavingsPanel />
      {/* FE120: recent files still on the Unraid cache and the mover schedule (on request) */}
      <CacheResidencyPanel />
      <IntegrityDuplicateRemediationCenter />
      <UnmonitorDeletedPanel />
      <div className="mt-3">
        <WatchedDownsizePanel />
        <RepresentationRetentionPanel />
        <DomainRetentionPolicies />
        <RepresentationSlotPolicies />
        <StorageBudgetPanel />
        <RecycleBinCard />
        <RecycleAutoPurgePanel />
      </div>
    </div>
  );
}
