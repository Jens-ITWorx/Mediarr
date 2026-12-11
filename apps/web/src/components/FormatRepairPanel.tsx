import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, SectionLabel } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

interface Preview {
  name: string;
  before: unknown;
  after: unknown;
  changed: boolean;
  previewHash: string;
  reason: string;
  affectedProfiles: { id: string; name: string; scores: Record<string, number> }[];
  historicalReports: { id: string; sourceApp: string; createdAt: string }[];
}

export function FormatRepairPanel() {
  const qc = useQueryClient();
  const formats = useQuery({
    queryKey: ["policy-formats"],
    queryFn: () => api<{ formats: { id: string; name: string }[] }>("/policy/formats"),
  });
  const observe = useObserveMode();
  const [formatId, setFormatId] = useState("");
  const [sourceApp, setSourceApp] = useState("radarr");
  const [source, setSource] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const preview = useMutation({
    mutationFn: () =>
      api<Preview>("/migration/formats/repair/preview", {
        method: "POST",
        body: JSON.stringify({ formatId, sourceApp, donorFormat: JSON.parse(source) }),
      }),
  });
  const apply = useMutation({
    mutationFn: () =>
      api<{ changed: boolean; version: number }>("/migration/formats/repair/apply", {
        method: "POST",
        body: JSON.stringify({
          formatId,
          sourceApp,
          donorFormat: JSON.parse(source),
          previewHash: preview.data?.previewHash,
          reviewed,
        }),
      }),
    onSuccess: async () => {
      preview.reset();
      setReviewed(false);
      await qc.invalidateQueries({ queryKey: ["policy-formats"] });
      await qc.invalidateQueries({ queryKey: ["policy-format-history"] });
    },
  });
  function reset() {
    preview.reset();
    apply.reset();
    setReviewed(false);
  }
  const pending = preview.isPending || apply.isPending;
  return (
    <details className="my-6 border border-rule p-4">
      <summary className="cursor-pointer text-sm font-semibold">{t("formatRepairPanel.repairAnImportedCustomFormat")}</summary>
      <p className="my-3 text-sm text-ink-3">{t("formatRepairPanel.pasteOneFreshCustomFormat")}</p>
      <fieldset disabled={pending} className="grid gap-3">
        <label className="grid gap-1 text-sm">{t("formatRepairPanel.existingFormat")}<select
            value={formatId}
            onChange={(event) => {
              reset();
              setFormatId(event.target.value);
            }}
          >
            <option value="">{t("formatRepairPanel.selectAFormat")}</option>
            {formats.data?.formats.map((format) => (
              <option key={format.id} value={format.id}>
                {format.name}
              </option>
            ))}
          </select>
        </label>
        {formats.isError && (
          <p role="alert">{t("formatRepairPanel.formatsCouldNotBeLoaded")}
            <button type="button" onClick={() => void formats.refetch()}>{t("formatRepairPanel.retry")}</button>
          </p>
        )}
        <label className="grid gap-1 text-sm">{t("formatRepairPanel.sourceApplication")}<select
            value={sourceApp}
            onChange={(event) => {
              reset();
              setSourceApp(event.target.value);
            }}
          >
            <option value="radarr">{t("formatRepairPanel.radarr")}</option>
            <option value="sonarr">{t("formatRepairPanel.sonarr")}</option>
            <option value="aonarr">{t("formatRepairPanel.aonarr")}</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">{t("formatRepairPanel.sourceCustomFormatJson")}<textarea
            rows={8}
            className="w-full min-w-0 text-xs"
            value={source}
            onChange={(event) => {
              reset();
              setSource(event.target.value);
            }}
          />
        </label>
        <Button
          type="button"
          disabled={!formatId || !source.trim()}
          onClick={() => {
            setReviewed(false);
            apply.reset();
            preview.mutate();
          }}
        >
          {preview.isPending ? t("formatRepairPanel.preparingPreview") : t("formatRepairPanel.previewRepair")}
        </Button>
        {preview.data && (
          <div className="grid min-w-0 gap-3">
            <p className="text-sm">{preview.data.reason}</p>
            <div className="grid min-w-0 gap-3 md:grid-cols-2">
              {(["before", "after"] as const).map((key) => (
                <div className="min-w-0" key={key}>
                  <SectionLabel>
                    {key === "before" ? t("formatRepairPanel.currentDefinition") : t("formatRepairPanel.proposedDefinition")}
                  </SectionLabel>
                  <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs">
                    {JSON.stringify(preview.data![key], null, 2)}
                  </pre>
                </div>
              ))}
            </div>
            <SectionLabel>{t("formatRepairPanel.affectedProfileScoresPreserved")}</SectionLabel>
            {preview.data.affectedProfiles.length ? (
              preview.data.affectedProfiles.map((profile) => (
                <p key={profile.id} className="break-all text-sm">
                  {profile.name}: {Object.values(profile.scores).join(", ")}
                </p>
              ))
            ) : (
              <p className="text-sm">{t("formatRepairPanel.noProfileCurrentlyScoresThis")}</p>
            )}
            <p className="text-sm">
              {t("formatRepairPanel.matchingHistoricalApplyReportsFound", { length: preview.data.historicalReports.length })}</p>
            {!preview.data.changed ? (
              <p className="text-sm">{t("formatRepairPanel.theCurrentDefinitionAlreadyMatches")}</p>
            ) : (
              <>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={reviewed}
                    onChange={(event) => setReviewed(event.target.checked)}
                  />{t("formatRepairPanel.iReviewedTheCompleteSource")}</label>
                <Button
                  type="button"
                  disabled={!reviewed || !observe.isSuccess || observe.data.observe}
                  onClick={() => apply.mutate()}
                >
                  {apply.isPending ? t("formatRepairPanel.applyingRepair") : t("formatRepairPanel.applyReviewedRepair")}
                </Button>
              </>
            )}
          </div>
        )}
      </fieldset>
      {observe.data?.observe && (
        <p className="mt-3 text-sm text-ink-3">{t("formatRepairPanel.observeAllowsPreviewApplyingA")}</p>
      )}
      {observe.isError && (
        <p role="alert">{t("formatRepairPanel.runtimePermissionsCouldNotBe")}</p>
      )}
      {(preview.error || apply.error) && (
        <p role="alert" className="mt-3 text-sm">
          {(preview.error ?? apply.error)?.message}
        </p>
      )}
      {apply.isSuccess && (
        <p role="status" className="mt-3 text-sm">{t("formatRepairPanel.repairSavedAsCustomFormat", { version: apply.data.version })}</p>
      )}
    </details>
  );
}
