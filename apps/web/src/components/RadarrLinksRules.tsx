import { useState, type FormEvent } from "react";
import { Button } from "./ui/index.js";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import {
  parseSonarrProviderReview,
  SONARR_PROVIDER_REVIEW_LIMIT,
  type SonarrProviderReviewed,
} from "../lib/sonarr-provider-review.js";
import { validCorrection } from "../lib/sonarr-report-review.js";

type SonarrMode = "links" | "metadata" | "provider";

interface Preview {
  reportId: string;
  links: number;
  files: {
    path: string;
    tmdbId?: string;
    tvdbId?: string;
    title: string;
    targets?: {
      native: { season: number; episode: number; tvdbId: number | null };
      local?: { season: number; episode: number } | null;
    }[];
  }[];
  episodes?: number;
  metadataRefreshes?: {
    path: string;
    title: string;
    before: { sizeBytes: number; inode: string };
    after: { sizeBytes: number; inode: string };
  }[];
  providerReviewed?: SonarrProviderReviewed[];
  removedPhrase?: { ruleName: string; value: string; remaining: string[] };
  held?: { path: string; reason: string }[];
  rules: {
    sourceId: string;
    spec: { name: string; mode: string; scope: { id: string }; alternatives: { value: string }[] };
  }[];
}

interface Applied {
  linksCreated: number;
  rulesCreated: number;
  rulesAlreadyPresent: number;
  backup: string;
  episodesCreated?: number;
  rulesUpdated?: number;
  assetsRefreshed?: number;
  retainedConfirmed?: number;
  aliasesVerified?: number;
  linksRebound?: number;
}

const providerDispositionLabels = {
  link: "migrationPage.scopedSonarrProviderLinkPaths",
  retain: "migrationPage.scopedSonarrProviderRetainPaths",
  rebind: "migrationPage.scopedSonarrProviderRebindPaths",
  release: "migrationPage.scopedSonarrProviderReleasePaths",
  accept: "migrationPage.scopedSonarrProviderAcceptPaths",
  detach: "migrationPage.scopedSonarrProviderDetachPaths",
} as const;

export function SonarrProviderReviewList({ rows }: { rows: SonarrProviderReviewed[] }) {
  return (
    <div className="my-2">
      <p>{t("migrationPage.scopedSonarrProviderReviewed", { count: rows.length })}</p>
      <ul className="my-1 space-y-1">
        {rows.map(({ path, disposition, episodeIds, previousEpisodeId }) => (
          <li key={path} className="break-words">
            {t(providerDispositionLabels[disposition])} · {path} ·{" "}
            {disposition === "rebind"
              ? t("migrationPage.scopedSonarrProviderRebindEpisodes", {
                  previous: previousEpisodeId || t("migrationPage.scopedSonarrProviderMissingEpisodeId"),
                  proposed: episodeIds.join(", ") || t("migrationPage.scopedSonarrProviderMissingEpisodeId"),
                })
              : episodeIds.length
                ? t("migrationPage.scopedSonarrProviderEpisodeIds", { ids: episodeIds.join(", ") })
                : t("migrationPage.scopedSonarrProviderNoEpisode")}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RadarrLinksRules({ source = "radarr" }: { source?: "radarr" | "sonarr" }) {
  const sonarr = source === "sonarr";
  const [preview, setPreview] = useState<Preview | null>(null);
  const [applied, setApplied] = useState<Applied | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [fileLimit, setFileLimit] = useState(100);
  const [filesOpen, setFilesOpen] = useState(false);
  const [phraseRemoval, setPhraseRemoval] = useState(false);
  const [sonarrMode, setSonarrMode] = useState<SonarrMode>("links");
  const metadataMode = sonarr && sonarrMode === "metadata";
  const providerMode = sonarr && sonarrMode === "provider";
  async function submit(event: FormEvent<HTMLFormElement>, reviewed?: Preview) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const apiKey = String(data.get("radarr-key") ?? "").trim();
    const url = String(data.get("radarr-url") ?? "").trim();
    const removeIgnoredPhrase = phraseRemoval ? String(data.get("remove-ignored-phrase") ?? "").trim() : "";
    const refreshMetadataPaths = !reviewed && metadataMode
      ? String(data.get("sonarr-metadata-paths") ?? "").split(/\r?\n/).filter(Boolean)
      : undefined;
    const verifyMetadataWithProvider = Boolean(refreshMetadataPaths?.length) &&
      data.has("sonarr-verify-metadata");
    if (!apiKey || (!reviewed && (!url || (phraseRemoval && !removeIgnoredPhrase)))) return;
    if (metadataMode && !reviewed && !refreshMetadataPaths?.length) return;
    const providerReview = !reviewed && providerMode
      ? parseSonarrProviderReview(
          String(data.get("sonarr-provider-link-paths") ?? ""),
          String(data.get("sonarr-provider-retain-paths") ?? ""),
          String(data.get("sonarr-provider-rebind-paths") ?? ""),
        )
      : undefined;
    if (providerReview && "error" in providerReview) {
      setPreview(null);
      setApplied(null);
      setError(t(({
        empty: "migrationPage.scopedSonarrProviderEmpty",
        duplicate: "migrationPage.scopedSonarrProviderDuplicate",
        limit: "migrationPage.scopedSonarrProviderLimit",
      } as const)[providerReview.error], { max: SONARR_PROVIDER_REVIEW_LIMIT }));
      return;
    }
    if (providerMode) {
      const password = form.elements.namedItem("radarr-key");
      if (password instanceof HTMLInputElement) password.value = "";
    } else {
      form.reset();
    }
    setError("");
    setApplied(null);
    setPending(true);
    if (!reviewed) {
      setPreview(null);
      setFileLimit(100);
      setFilesOpen(false);
    }
    try {
      if (reviewed) {
        setApplied(
          await api<Applied>("/migration/" + source + "/links-rules/apply", {
            method: "POST",
            body: JSON.stringify({ reportId: reviewed.reportId, apiKey }),
          })
        );
      } else {
        setPreview(
          await api<Preview>("/migration/" + source + "/links-rules/preview", {
            method: "POST",
            body: JSON.stringify({
              url, apiKey,
              ...(removeIgnoredPhrase ? { removeIgnoredPhrase } : {}),
              ...(refreshMetadataPaths ? { refreshMetadataPaths } : {}),
              ...(verifyMetadataWithProvider ? { verifyMetadataWithProvider: true } : {}),
              ...(providerReview ? { providerReview: providerReview.selections } : {}),
            }),
          })
        );
      }
    } catch (error) {
      setError(error instanceof Error ? error.message :
        t(sonarr ? "migrationPage.scopedSonarrFailed" : "migrationPage.scopedRadarrFailed"));
    } finally {
      setPending(false);
    }
  }
  const control = "min-h-10 rounded-control border border-rule bg-interactive px-3 text-ink";
  const metadataBlocked = preview?.metadataRefreshes !== undefined &&
    (!preview.metadataRefreshes.length || Boolean(preview.held?.length));
  const providerBlocked = providerMode &&
    (!preview?.providerReviewed?.length || Boolean(preview.held?.length) ||
      preview.providerReviewed.some((row) =>
        row.disposition === "rebind" &&
          !validCorrection(row.episodeIds, row.previousEpisodeId, row.previousEpisodeIds)));
  const providerApplied = applied &&
    (applied.retainedConfirmed !== undefined || applied.aliasesVerified !== undefined ||
      applied.linksRebound !== undefined);
  return (
    <details className="my-4 rounded-control border border-rule p-3 text-ui">
      <summary className="cursor-pointer font-medium">
        {t(sonarr ? "migrationPage.scopedSonarrTitle" : "migrationPage.scopedRadarrTitle")}
      </summary>
      <p className="mt-2 text-ink-2">
        {t(sonarr ? "migrationPage.scopedSonarrHint" : "migrationPage.scopedRadarrHint")}
      </p>
      <form onSubmit={(event) => void submit(event)} className="my-3 flex flex-wrap gap-2">
        <input
          className={control}
          type="url"
          name="radarr-url"
          required
          aria-label={t(sonarr ? "migrationPage.scopedSonarrUrl" : "migrationPage.scopedRadarrUrl")}
          placeholder={sonarr ? "http://host:8989" : "http://host:7878"}
          disabled={pending}
        />
        <input
          className={control}
          type="password"
          name="radarr-key"
          required
          autoComplete="off"
          aria-label={t(sonarr ? "migrationPage.scopedSonarrKey" : "migrationPage.scopedRadarrKey")}
          disabled={pending}
        />
        {!sonarr && <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={phraseRemoval}
            onChange={(event) => setPhraseRemoval(event.currentTarget.checked)}
            disabled={pending}
          />
          {t("migrationPage.scopedRadarrPhraseMode")}
        </label>}
        {phraseRemoval && !sonarr && (
          <input
            className={control}
            name="remove-ignored-phrase"
            maxLength={200}
            required
            aria-label={t("migrationPage.scopedRadarrRemovePhrase")}
            placeholder={t("migrationPage.scopedRadarrRemovePhrase")}
            disabled={pending}
          />
        )}
        {sonarr && (
          <label className="basis-full">
            {t("migrationPage.scopedSonarrOperation")}
            <select
              className={control + " ml-2 max-w-full"}
              value={sonarrMode}
              onChange={(event) => {
                setSonarrMode(event.currentTarget.value as SonarrMode);
                setPreview(null);
                setApplied(null);
                setError("");
                setFilesOpen(false);
              }}
              disabled={pending}
            >
              <option value="links">{t("migrationPage.scopedSonarrLinksMode")}</option>
              <option value="metadata">{t("migrationPage.scopedSonarrMetadataMode")}</option>
              <option value="provider">{t("migrationPage.scopedSonarrProviderMode")}</option>
            </select>
          </label>
        )}
        {sonarr && metadataMode && (
          <>
            <label className="basis-full">
              {t("migrationPage.scopedSonarrMetadataPaths")}
              <textarea
                className={control + " mt-1 block w-full py-2"}
                name="sonarr-metadata-paths"
                required
                rows={4}
                disabled={pending}
              />
            </label>
            <label className="flex basis-full items-center gap-2">
              <input type="checkbox" name="sonarr-verify-metadata" disabled={pending} />
              {t("migrationPage.scopedSonarrMetadataVerifyProvider")}
            </label>
          </>
        )}
        {providerMode && (
          <fieldset className="grid min-w-0 basis-full gap-2 sm:grid-cols-3">
            <legend className="mb-1">{t("migrationPage.scopedSonarrProviderPaths", {
              max: SONARR_PROVIDER_REVIEW_LIMIT,
            })}</legend>
            <label className="min-w-0">
              {t("migrationPage.scopedSonarrProviderLinkPaths")}
              <textarea className={control + " mt-1 block w-full py-2"} name="sonarr-provider-link-paths"
                rows={4} disabled={pending} />
            </label>
            <label className="min-w-0">
              {t("migrationPage.scopedSonarrProviderRetainPaths")}
              <textarea className={control + " mt-1 block w-full py-2"} name="sonarr-provider-retain-paths"
                rows={4} disabled={pending} />
            </label>
            <label className="min-w-0">
              {t("migrationPage.scopedSonarrProviderRebindPaths")}
              <textarea className={control + " mt-1 block w-full py-2"} name="sonarr-provider-rebind-paths"
                rows={4} disabled={pending} />
            </label>
            <p className="text-ink-2 sm:col-span-3">{t("migrationPage.scopedSonarrProviderRebindProof")}</p>
          </fieldset>
        )}
        <Button disabled={pending} type="submit">
          {t(metadataMode ? "migrationPage.scopedSonarrMetadataPreview" :
            providerMode ? "migrationPage.scopedSonarrProviderPreview" :
            phraseRemoval ? "migrationPage.scopedRadarrPreviewPhrase" : "migrationPage.scopedRadarrPreview")}
        </Button>
      </form>
      {preview && (
        <div className="mt-3">
          {preview.removedPhrase ? (
            <p>{t("migrationPage.scopedRadarrPhrasePreview", {
              rule: preview.removedPhrase.ruleName,
              term: preview.removedPhrase.value,
              remaining: preview.removedPhrase.remaining.join(", "),
            })}</p>
          ) : preview.metadataRefreshes === undefined && <p>
            {t("migrationPage.scopedRadarrSummary", {
              links: preview.links,
              rules: preview.rules.length,
            })}
          </p>}
          {sonarr && preview.metadataRefreshes === undefined && (
            <p>
              {t("migrationPage.scopedSonarrSummary", {
                episodes: preview.episodes ?? 0,
                held: preview.held?.length ?? 0,
              })}
            </p>
          )}
          {preview.providerReviewed && <SonarrProviderReviewList rows={preview.providerReviewed} />}
          {providerBlocked && <p>{t("migrationPage.scopedSonarrProviderBlocked")}</p>}
          {preview.metadataRefreshes !== undefined ? (
            <div className="my-2">
              <p>{t("migrationPage.scopedSonarrMetadataCount", { count: preview.metadataRefreshes.length })}</p>
              <ul className="max-h-72 overflow-auto py-1">
                {preview.metadataRefreshes.map(({ path, title, before, after }) => (
                  <li key={path} className="break-words py-1">
                    {title} · {path} ·{" "}
                    {t("migrationPage.scopedSonarrMetadataWitness", {
                      beforeSize: formatNumber(before.sizeBytes), afterSize: formatNumber(after.sizeBytes),
                      beforeInode: before.inode, afterInode: after.inode,
                    })}
                  </li>
                ))}
              </ul>
              {Boolean(preview.held?.length) && <p>{t("migrationPage.scopedSonarrMetadataHeld")}</p>}
            </div>
          ) : <details className="my-2" onToggle={(event) => setFilesOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer">
              {t(sonarr ? "migrationPage.scopedSonarrFiles" : "migrationPage.scopedRadarrFiles")}
            </summary>
            {filesOpen && (
              <>
                <ul className="max-h-72 overflow-auto py-1">
                  {preview.files.slice(0, fileLimit).map((file) => (
                    <li key={file.path} className="break-words py-1">
                      {file.title} · {sonarr ? "TVDB " + file.tvdbId : "TMDB " + file.tmdbId} ·{" "}
                      {file.path}
                      {file.targets?.map(
                        ({ native, local }) =>
                          " · S" +
                          native.season +
                          "E" +
                          native.episode +
                          (native.tvdbId ? " (TVDB " + native.tvdbId + ")" : "") +
                          (local &&
                          (local.season !== native.season || local.episode !== native.episode)
                            ? " → S" + local.season + "E" + local.episode
                            : "")
                      )}
                    </li>
                  ))}
                </ul>
                {fileLimit < preview.files.length && (
                  <Button type="button" onClick={() => setFileLimit(fileLimit + 100)}>
                    {t("migrationPage.scopedSonarrMore")}
                  </Button>
                )}
              </>
            )}
          </details>}
          {Boolean(preview.held?.length) && (
            <details className="my-2">
              <summary className="cursor-pointer">{t("migrationPage.scopedSonarrHeld")}</summary>
              <ul className="max-h-72 overflow-auto py-1">
                {preview.held?.map((file, index) => (
                  <li key={file.path + index} className="break-words py-1">
                    {file.path} · {file.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <ul className="my-2 list-disc pl-5">
            {preview.rules.map((rule) => (
              <li key={rule.sourceId}>
                {rule.spec.name} · {rule.spec.scope.id} · {rule.spec.mode} ·{" "}
                {rule.spec.alternatives.map((term) => term.value).join(", ")}
              </li>
            ))}
          </ul>
          <form onSubmit={(event) => void submit(event, preview)} className="flex flex-wrap gap-2">
            <input
              className={control}
              type="password"
              name="radarr-key"
              required
              autoComplete="off"
              aria-label={t("migrationPage.reEnterApiKey")}
              disabled={pending || Boolean(applied) || metadataBlocked || providerBlocked}
            />
            <Button disabled={pending || Boolean(applied) || metadataBlocked || providerBlocked} type="submit">
              {t(preview.metadataRefreshes !== undefined ? "migrationPage.scopedSonarrMetadataApply" :
                providerMode ? "migrationPage.scopedSonarrProviderApply" :
                preview.removedPhrase ? "migrationPage.scopedRadarrApplyPhrase" : "migrationPage.scopedRadarrApply")}
            </Button>
          </form>
        </div>
      )}
      {pending && <p role="status">{t("common.loading")}</p>}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {applied && (
        <p role="status" className="text-success">
          {applied.assetsRefreshed !== undefined ? t("migrationPage.scopedSonarrMetadataApplied", {
            count: applied.assetsRefreshed, backup: applied.backup,
          }) : providerApplied
            ? t("migrationPage.scopedSonarrProviderApplied", {
                links: applied.linksCreated, retained: applied.retainedConfirmed ?? 0,
                aliases: applied.aliasesVerified ?? 0, episodes: applied.episodesCreated ?? 0,
                backup: applied.backup,
              })
            : applied.rulesUpdated ? t("migrationPage.scopedRadarrPhraseApplied", { backup: applied.backup }) :
          t("migrationPage.scopedRadarrApplied", {
            links: applied.linksCreated,
            rules: applied.rulesCreated,
            present: applied.rulesAlreadyPresent,
            backup: applied.backup,
          })}
          {applied.linksRebound !== undefined &&
            " " + t("migrationPage.scopedSonarrProviderRebound", { count: applied.linksRebound })}
          {sonarr && applied.assetsRefreshed === undefined && !providerApplied &&
            " " +
              t("migrationPage.scopedSonarrApplied", { episodes: applied.episodesCreated ?? 0 })}
        </p>
      )}
    </details>
  );
}
