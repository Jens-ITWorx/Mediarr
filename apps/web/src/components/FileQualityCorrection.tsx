import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface FileQuality {
  effectiveQuality: string;
  parsedQuality: string;
  override: {
    quality: string;
    originalQuality: string | null;
    reason: string;
    setAt: string;
  } | null;
  options: string[];
}

/**
 * Correct a misdetected file quality (audited; upgrade decisions use it). Loaded only when opened;
 * the original import value is kept and can be restored.
 */
export function FileQualityCorrection({ fileAssetId }: { fileAssetId: string }) {
  const session = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [quality, setQuality] = useState("");
  const [reason, setReason] = useState("");
  const key = ["file-quality", fileAssetId];
  const current = useQuery({
    queryKey: key,
    enabled: open,
    retry: false,
    queryFn: () => api<FileQuality>(`/library/files/${encodeURIComponent(fileAssetId)}/quality`),
  });
  const change = useMutation({
    mutationFn: (input: { clear: true } | { quality: string; reason: string }) =>
      api<FileQuality>(`/library/files/${encodeURIComponent(fileAssetId)}/quality`, {
        method: "clear" in input ? "DELETE" : "PUT",
        ...("clear" in input ? {} : { body: JSON.stringify(input) }),
      }),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      setReason("");
      setQuality("");
      void qc.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "file-quality" });
    },
  });
  const data = current.data;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (quality && reason.trim().length >= 3) change.mutate({ quality, reason: reason.trim() });
  };
  // Corrections are administrator-only; others never see the control.
  if (session.data?.user.role !== "admin") return null;
  return (
    <details
      className="mt-3 text-ui"
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("fileQualityCorrection.correctQualityReleaseGroupCustom")}</summary>
      {current.isPending && open && <p role="status">{t("fileQualityCorrection.loadingQuality")}</p>}
      {current.isError && (
        <p role="alert" className="text-danger">
          {current.error.message}
        </p>
      )}
      {data && (
        <div className="mt-2 space-y-2">
          <p>{t("fileQualityCorrection.recorded")}<strong>{data.effectiveQuality}</strong>{t("fileQualityCorrection.fromTheFileName", { parsedQuality: data.parsedQuality, override: data.override &&
              t("residual.corrected_from_value0_value1_4b1153", { value0: data.override.originalQuality ?? t("comicsPage.unknown"), value1: data.override.reason }) })}
          </p>
          <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
            <select
              aria-label={t("fileQualityCorrection.correctQuality")}
              value={quality}
              onChange={(event) => setQuality(event.target.value)}
              className="min-h-11 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
            >
              <option value="">{t("fileQualityCorrection.chooseQuality")}</option>
              {data.options.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
            <input
              aria-label={t("fileQualityCorrection.reasonForTheCorrection")}
              placeholder={t("fileQualityCorrection.reason")}
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
              className="min-h-11 w-56 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
            />
            <DirtyFormActions dirty={!!quality || !!reason} revision={JSON.stringify([quality, reason])} busy={change.isPending} label={t("fileQualityCorrection.saveCorrection")} onCancel={() => { setQuality(""); setReason(""); change.reset(); }} className="flex flex-wrap gap-2"><Button
              type="submit"
              disabled={!quality || reason.trim().length < 3 || change.isPending}
            >{t("fileQualityCorrection.saveCorrection")}</Button></DirtyFormActions>
            {data.override && (
              <Button
                type="button"
                variant="ghost"
                disabled={change.isPending}
                onClick={() => change.mutate({ clear: true })}
              >{t("fileQualityCorrection.restoreImportedQuality")}</Button>
            )}
          </form>
          <p className="text-ink-3">{t("fileQualityCorrection.upgradesCompareAgainstTheRecorded")}</p>
          {change.isError && (
            <p role="alert" className="text-danger">
              {change.error.message}
            </p>
          )}
        </div>
      )}
      {open && <ReleaseGroupCorrection fileAssetId={fileAssetId} />}
      {open && <CustomFormatCorrection fileAssetId={fileAssetId} />}
      {open && <LanguageCorrection fileAssetId={fileAssetId} />}
    </details>
  );
}

/** Release-group correction for the naming {ReleaseGroup} token, bound to the current bytes. */
function ReleaseGroupCorrection({ fileAssetId }: { fileAssetId: string }) {
  const qc = useQueryClient();
  const [group, setGroup] = useState("");
  const [reason, setReason] = useState("");
  const key = ["file-release-group", fileAssetId];
  const url = `/library/files/${encodeURIComponent(fileAssetId)}/release-group`;
  const current = useQuery({
    queryKey: key,
    retry: false,
    queryFn: () => api<{ override: { releaseGroup: string; reason: string } | null }>(url),
  });
  const change = useMutation({
    mutationFn: (input: { clear: true } | { releaseGroup: string; reason: string }) =>
      api<{ override: { releaseGroup: string; reason: string } | null }>(url, {
        method: "clear" in input ? "DELETE" : "PUT",
        ...("clear" in input ? {} : { body: JSON.stringify(input) }),
      }),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      setGroup("");
      setReason("");
    },
  });
  const override = current.data?.override ?? null;
  return (
    <form
      className="flex flex-wrap items-center gap-2 border-t border-rule pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (group.trim() && reason.trim().length >= 3)
          change.mutate({ releaseGroup: group.trim(), reason: reason.trim() });
      }}
    >
      <span className="basis-full text-ink-2">{t("fileQualityCorrection.releaseGroup", { value: current.isError
          ? t("residual.unavailable_ba691b")
          : override
            ? t("residual.value0_corrected_value1_29b856", { value0: override.releaseGroup, value1: override.reason })
            : t("residual.from_the_import_f017ef") })}
      </span>
      {current.isError && (
        <p role="alert" className="basis-full text-danger">
          {current.error.message}
        </p>
      )}
      <input
        aria-label={t("fileQualityCorrection.correctReleaseGroup")}
        placeholder={t("fileQualityCorrection.releaseGroup2")}
        value={group}
        maxLength={64}
        onChange={(event) => setGroup(event.target.value)}
        className="min-h-11 w-40 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
      />
      <input
        aria-label={t("fileQualityCorrection.reasonForTheReleaseGroup")}
        placeholder={t("fileQualityCorrection.reason")}
        value={reason}
        maxLength={300}
        onChange={(event) => setReason(event.target.value)}
        className="min-h-11 w-56 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
      />
      <DirtyFormActions dirty={!!group || !!reason} revision={JSON.stringify([group, reason])} busy={change.isPending} label={t("fileQualityCorrection.saveGroup")} onCancel={() => { setGroup(""); setReason(""); change.reset(); }} className="flex flex-wrap gap-2"><Button
        type="submit"
        disabled={!group.trim() || reason.trim().length < 3 || change.isPending}
      >{t("fileQualityCorrection.saveGroup")}</Button></DirtyFormActions>
      {override && (
        <Button
          type="button"
          variant="ghost"
          disabled={change.isPending}
          onClick={() => change.mutate({ clear: true })}
        >{t("fileQualityCorrection.useTheImportedGroup")}</Button>
      )}
      {change.isError && (
        <p role="alert" className="basis-full text-danger">
          {change.error.message}
        </p>
      )}
    </form>
  );
}

interface FileCustomFormats {
  formats: { id: string; name: string }[];
  parsedFormatIds: string[];
  override: { formatIds: string[]; reason: string; setAt: string } | null;
}

/**
 * Custom-format correction (TODO 142): states which custom formats the file on disk matches, so
 * format-score upgrades and cutoffs know its current score. Bound to the current bytes.
 */
function CustomFormatCorrection({ fileAssetId }: { fileAssetId: string }) {
  const qc = useQueryClient();
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [reason, setReason] = useState("");
  const key = ["file-custom-formats", fileAssetId];
  const url = `/library/files/${encodeURIComponent(fileAssetId)}/custom-formats`;
  const current = useQuery({
    queryKey: key,
    retry: false,
    queryFn: () => api<FileCustomFormats>(url),
  });
  const change = useMutation({
    mutationFn: (input: { clear: true } | { formatIds: string[]; reason: string }) =>
      api<FileCustomFormats>(url, {
        method: "clear" in input ? "DELETE" : "PUT",
        ...("clear" in input ? {} : { body: JSON.stringify(input) }),
      }),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      setChosen(null);
      setReason("");
    },
  });
  const data = current.data;
  const names = (ids: string[]) =>
    ids
      .map((id) => data?.formats.find((format) => format.id === id)?.name ?? id)
      .join(", ") || "none";
  // Only formats that still exist can be selected (a deleted format is dropped on the next save).
  const known = new Set(data?.formats.map((format) => format.id) ?? []);
  const selected = (chosen ?? data?.override?.formatIds ?? data?.parsedFormatIds ?? []).filter(
    (id) => known.has(id)
  );
  const toggle = (id: string) =>
    setChosen(selected.includes(id) ? selected.filter((v) => v !== id) : [...selected, id]);
  return (
    <div className="mt-3 space-y-2 border-t border-rule pt-2">
      {current.isError && (
        <p role="alert" className="text-danger">
          {current.error.message}
        </p>
      )}
      {data && (
        <>
          <p>{t("fileQualityCorrection.customFormats")}
            <strong>
              {data.override ? names(data.override.formatIds) : t("fileQualityCorrection.unknownForTheFileOn")}
            </strong>
            {data.override
              ? t("fileQualityCorrection.corrected", { reason: data.override.reason })
              : t("fileQualityCorrection.theFileNameMatches", { names: names(data.parsedFormatIds) })}
          </p>
          {data.formats.length === 0 ? (
            <p className="text-ink-3">{t("fileQualityCorrection.noCustomFormatsAreConfigured")}</p>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (reason.trim().length >= 3)
                  change.mutate({ formatIds: selected, reason: reason.trim() });
              }}
              className="space-y-2"
            >
              <fieldset className="flex flex-wrap gap-x-4 gap-y-1">
                <legend className="sr-only">{t("fileQualityCorrection.customFormatsThisFileMatches")}</legend>
                {data.formats.map((format) => (
                  <label key={format.id} className="flex min-h-11 items-center gap-1.5 md:min-h-0">
                    <input
                      type="checkbox"
                      checked={selected.includes(format.id)}
                      onChange={() => toggle(format.id)}
                    />
                    {format.name}
                  </label>
                ))}
              </fieldset>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label={t("fileQualityCorrection.reasonForTheCustomFormat")}
                  placeholder={t("fileQualityCorrection.reason")}
                  value={reason}
                  maxLength={300}
                  onChange={(event) => setReason(event.target.value)}
                  className="min-h-11 w-56 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
                />
                <DirtyFormActions dirty={chosen !== null || !!reason} revision={JSON.stringify([chosen, reason])} busy={change.isPending} label={t("fileQualityCorrection.saveCustomFormats")} onCancel={() => { setChosen(null); setReason(""); change.reset(); }} className="flex flex-wrap gap-2"><Button type="submit" disabled={reason.trim().length < 3 || change.isPending}>{t("fileQualityCorrection.saveCustomFormats")}</Button></DirtyFormActions>
                {data.override && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={change.isPending}
                    onClick={() => change.mutate({ clear: true })}
                  >{t("fileQualityCorrection.clearCorrection")}</Button>
                )}
              </div>
            </form>
          )}
          <p className="text-ink-3">{t("fileQualityCorrection.formatScoreUpgradesAndCutoffs")}</p>
          {change.isError && (
            <p role="alert" className="text-danger">
              {change.error.message}
            </p>
          )}
        </>
      )}
    </div>
  );
}

interface FileLanguages {
  analysedLanguages: string[];
  effectiveLanguages: string[];
  override: { reason: string; setAt: string } | null;
}

/** Audio-language correction (TODO 142): subtitle Wanted uses it while it still describes the file. */
function LanguageCorrection({ fileAssetId }: { fileAssetId: string }) {
  const qc = useQueryClient();
  const [languages, setLanguages] = useState("");
  const [reason, setReason] = useState("");
  const key = ["file-languages", fileAssetId];
  const url = `/library/files/${encodeURIComponent(fileAssetId)}/languages`;
  const current = useQuery({ queryKey: key, retry: false, queryFn: () => api<FileLanguages>(url) });
  const codes = languages
    .split(/[\s,]+/)
    .map((code) => code.trim().toLowerCase())
    .filter(Boolean);
  const valid = codes.length > 0 && codes.every((code) => /^[a-z]{2,3}$/.test(code));
  const change = useMutation({
    mutationFn: (input: { clear: true } | { audioLanguages: string[]; reason: string }) =>
      api<FileLanguages>(url, {
        method: "clear" in input ? "DELETE" : "PUT",
        ...("clear" in input ? {} : { body: JSON.stringify(input) }),
      }),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      setLanguages("");
      setReason("");
    },
  });
  const data = current.data;
  return (
    <div className="mt-3 space-y-2 border-t border-rule pt-2">
      {current.isError && (
        <p role="alert" className="text-danger">
          {current.error.message}
        </p>
      )}
      {data && (
        <>
          <p>{t("fileQualityCorrection.audioLanguages")}<strong>{data.effectiveLanguages.join(", ") || t("fileQualityCorrection.unknown")}</strong>
            {data.override
              ? t("fileQualityCorrection.correctedFrom", { analysedLanguages: data.analysedLanguages.join(", ") || t("residual.untagged_6ca200"), reason: data.override.reason })
              : t("fileQualityCorrection.asAnalysed")}
          </p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (valid && reason.trim().length >= 3)
                change.mutate({ audioLanguages: codes, reason: reason.trim() });
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              aria-label={t("fileQualityCorrection.spokenAudioLanguages")}
              placeholder={t("fileQualityCorrection.eGEnJa")}
              value={languages}
              onChange={(event) => setLanguages(event.target.value)}
              className="min-h-11 w-40 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
            />
            <input
              aria-label={t("fileQualityCorrection.reasonForTheLanguageCorrection")}
              placeholder={t("fileQualityCorrection.reason")}
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
              className="min-h-11 w-56 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
            />
            <DirtyFormActions dirty={!!languages || !!reason} revision={JSON.stringify([languages, reason])} busy={change.isPending} label={t("fileQualityCorrection.saveLanguages")} onCancel={() => { setLanguages(""); setReason(""); change.reset(); }} className="flex flex-wrap gap-2"><Button type="submit" disabled={!valid || reason.trim().length < 3 || change.isPending}>{t("fileQualityCorrection.saveLanguages")}</Button></DirtyFormActions>
            {data.override && (
              <Button
                type="button"
                variant="ghost"
                disabled={change.isPending}
                onClick={() => change.mutate({ clear: true })}
              >{t("fileQualityCorrection.useAnalysedLanguages")}</Button>
            )}
          </form>
          <p className="text-ink-3">{t("fileQualityCorrection.subtitleWantedUsesTheseLanguages")}</p>
          {change.isError && (
            <p role="alert" className="text-danger">
              {change.error.message}
            </p>
          )}
        </>
      )}
    </div>
  );
}
