import { applicationReason } from "../i18n/application-message.js";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button, FormField, Panel, SelectInput, StateChip, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { releasesObserve } from "../lib/observe-release.js";
import { ObserveReleasePreview } from "./ObserveReleasePreview.js";

type Mode = "observe" | "shadow" | "partial" | "full";
type ScopeDomain = "movie" | "series" | "music" | "book" | "audiobook";
/** Music, Book and Audiobook units and multi-season packs exist only in a v3 scope (2026-10-29). */
const V3_DOMAINS: readonly ScopeDomain[] = ["music", "book", "audiobook"];
const DOMAIN_LABELS: Record<ScopeDomain, string> = {
  get movie() { return t("takeoverPanel.movies"); },
  get series() { return t("takeoverPanel.seriesEpisodes"); },
  get music() { return t("takeoverPanel.musicRenditions"); },
  get book() { return t("takeoverPanel.bookEditions"); },
  get audiobook() { return t("takeoverPanel.audiobookEditions"); },
};
const scopeVersion = (domain: ScopeDomain, selections: { resourceRef: string }[]): 2 | 3 =>
  V3_DOMAINS.includes(domain) || selections.some((s) => s.resourceRef.startsWith("seasons:"))
    ? 3
    : 2;
interface ScopeSelection {
  version?: 1 | 2 | 3;
  domain: ScopeDomain;
  rootFolderIds: string[];
  selections?: { resourceRef: string; slotKey: string }[];
  newMovie?: { tmdbId: number; title: string; year: number; qualityProfileId: string; representationProfileId: string };
}
interface Evidence {
  configurationReportIds: string[];
  fileReportIds: string[];
  backupName: string;
  donorsStopped: boolean;
  scope?: ScopeSelection;
}
interface ReportChoice {
  id: string;
  source: string;
  location: string;
  createdAt: string;
}
interface ControlState {
  state: {
    mode: Mode | "unmanaged";
    version: number;
    updatedAt: string | null;
    scope?: ScopeSelection;
  };
  evidenceChoices: {
    configurationReports: ReportChoice[];
    fileReports: ReportChoice[];
    backups: { name: string; createdAt: string }[];
    roots?: { id: string; path: string; domain?: ScopeDomain }[];
    movieProfiles?: { qualityProfileId: string; representationProfileId: string; name: string; rootFolderId: string; path: string }[];
  };
}
interface Preview {
  reportId: string;
  expectedVersion: number;
  target: Mode;
  expiresAt: string;
  blockers: string[];
}

/** Takeover is an explicit preview → revalidated transition, never a cosmetic mode toggle. */
export function TakeoverPanel() {
  const qc = useQueryClient();
  const state = useQuery({
    queryKey: ["migration-takeover"],
    queryFn: () => api<ControlState>("/migration/takeover"),
    refetchInterval: (query) => query.state.data?.state.scope?.newMovie ? 5_000 : false,
  });
  const [target, setTarget] = useState<Mode>("observe");
  const [scope, setScope] = useState<ScopeSelection>({
    version: 2,
    domain: "movie",
    rootFolderIds: [],
    selections: [],
  });
  const [evidence, setEvidence] = useState<Evidence>({
    configurationReportIds: [],
    fileReportIds: [],
    backupName: "",
    donorsStopped: false,
  });
  const [pilotType, setPilotType] = useState("existing");
  const [newMovie, setNewMovie] = useState({ title: "", year: "", tmdbId: "", qualityProfileId: "" });
  const newMovieMode = scope.domain === "movie" && pilotType === "seerr";
  const movieProfiles = state.data?.evidenceChoices.movieProfiles ?? [];
  const movieProfile = movieProfiles.find((profile) => profile.qualityProfileId === newMovie.qualityProfileId);
  const canReviewMovie = !!movieProfile && newMovie.title.trim().length > 0 &&
    /^\d{4}$/.test(newMovie.year) && Number.isSafeInteger(Number(newMovie.tmdbId)) &&
    /^[1-9]\d*$/.test(newMovie.tmdbId);
  const preview = useMutation({
    mutationFn: () =>
      api<Preview>("/migration/takeover/preview", {
        method: "POST",
        body: JSON.stringify({
          target,
          evidence: {
            ...evidence,
            ...(target === "partial"
              ? {
                  scope: newMovieMode && movieProfile ? {
                    version: 2,
                    domain: "movie",
                    rootFolderIds: [movieProfile.rootFolderId],
                    newMovie: {
                      title: newMovie.title.trim(), year: Number(newMovie.year), tmdbId: Number(newMovie.tmdbId),
                      qualityProfileId: movieProfile.qualityProfileId,
                      representationProfileId: movieProfile.representationProfileId,
                    },
                  } : {
                    ...scope,
                    version: scopeVersion(scope.domain, scope.selections ?? []),
                  },
                }
              : {}),
          },
        }),
      }),
  });
  const refresh = async () => {
    preview.reset();
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["migration-takeover"] }),
      qc.invalidateQueries({ queryKey: ["operations-observe"] }),
      qc.invalidateQueries({ queryKey: ["ops-mode"] }),
      qc.invalidateQueries({ queryKey: ["migration-reports"] }),
      qc.invalidateQueries({ queryKey: ["migration-takeover-resources"] }),
    ]);
  };
  const transition = useMutation({
    mutationFn: () => {
      if (!preview.data) throw new Error(t("takeoverPanel.previewThisTransitionFirst"));
      return api("/migration/takeover/transition", {
        method: "POST",
        body: JSON.stringify({
          reportId: preview.data.reportId,
          expectedVersion: preview.data.expectedVersion,
        }),
      });
    },
    onSuccess: refresh,
  });
  const rollback = useMutation({
    mutationFn: () =>
      api("/migration/takeover/rollback", {
        method: "POST",
        body: JSON.stringify({ expectedVersion: state.data?.state.version }),
      }),
    onSuccess: refresh,
  });
  const backup = useMutation({
    mutationFn: () => api<{ name: string }>("/migration/takeover/backup", { method: "POST" }),
    onSuccess: async (result) => {
      setEvidence((current) => ({ ...current, backupName: result.name }));
      await refresh();
    },
  });
  const busy = preview.isPending || transition.isPending || rollback.isPending || backup.isPending;
  const updateEvidence = (patch: Partial<Evidence>) => {
    setEvidence((current) => ({ ...current, ...patch }));
    preview.reset();
    transition.reset();
  };
  const editMovie = (patch: Partial<typeof newMovie>) => {
    setNewMovie((current) => ({ ...current, ...patch }));
    preview.reset();
    transition.reset();
  };
  if (state.isPending)
    return (
      <Panel title={t("takeoverPanel.migrationTakeover")}>
        <p role="status">{t("takeoverPanel.loadingTakeoverState")}</p>
      </Panel>
    );
  if (state.isError || !state.data)
    return (
      <Panel title={t("takeoverPanel.migrationTakeover")}>
        <p role="alert">{t("takeoverPanel.takeoverStateCouldNotBe", { message: state.error?.message })}</p>
        <Button onClick={() => void state.refetch()}>{t("takeoverPanel.retryLoadingTakeoverState")}</Button>
      </Panel>
    );
  const control = state.data;
  const error = preview.error ?? transition.error ?? rollback.error ?? backup.error;
  const reportChoices = (
    field: "configurationReportIds" | "fileReportIds",
    title: string,
    choices: ReportChoice[]
  ) => (
    <fieldset className="grid min-w-0 gap-2 border-t border-rule pt-3" disabled={busy}>
      <legend className="text-ui font-medium">{title}</legend>
      {choices.length === 0 && (
        <p className="text-meta text-ink-2">{t("takeoverPanel.completeThisMigrationStepBelow")}</p>
      )}
      {choices.map((report) => (
        <label key={report.id} className="flex items-start gap-2 text-meta">
          <input
            type="checkbox"
            checked={evidence[field].includes(report.id)}
            onChange={(event) =>
              updateEvidence({
                [field]: event.target.checked
                  ? [...evidence[field], report.id]
                  : evidence[field].filter((id) => id !== report.id),
              })
            }
          />
          <span className="min-w-0 break-words">
            {report.source} · {formatDateTime(report.createdAt)}
            <span className="block text-ink-2">{report.location}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
  return (
    <Panel
      title={t("takeoverPanel.migrationTakeover")}
      description={t("takeoverPanel.observeTheExistingStackReview")}
    >
      <div className="grid gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <StateChip tone={control.state.mode === "full" ? "success" : "info"}>
            {control.state.mode}
          </StateChip>
          <span className="text-meta text-ink-2">
            {control.state.updatedAt
              ? t("takeoverPanel.lastTransition", { formatDateTime: formatDateTime(control.state.updatedAt) })
              : t("takeoverPanel.noTakeoverTransitionRecorded")}
          </span>
          {control.state.mode !== "observe" && (
            <Button disabled={busy} onClick={() => rollback.mutate()}>{t("takeoverPanel.returnToObserve")}</Button>
          )}
        </div>
        {control.state.mode === "partial" && control.state.scope?.newMovie && (
          <p role="status" className="text-ui">
            {t("takeoverPanel.seerrWaiting", { title: control.state.scope.newMovie.title, year: control.state.scope.newMovie.year })}
          </p>
        )}
        {control.state.mode === "partial" && !control.state.scope?.newMovie && (
          <PartialAcquisition
            key={control.state.version}
            version={control.state.version}
            scope={control.state.scope}
            disabled={busy}
          />
        )}
        <details open={control.state.mode !== "partial" && control.state.mode !== "full"}>
          <summary className="cursor-pointer text-ui font-medium">{t("takeoverPanel.reviewOrChangeTakeoverStage")}</summary>
          <div className="grid gap-4 pt-4">
            <FormField label={t("takeoverPanel.nextStage")} htmlFor="takeover-stage">
              <SelectInput
                id="takeover-stage"
                value={target}
                disabled={busy}
                onChange={(event) => {
                  setTarget(event.target.value as Mode);
                  preview.reset();
                  transition.reset();
                }}
              >
                <option value="observe">{t("takeoverPanel.observeInspectWithoutSideEffects")}</option>
                <option value="shadow">{t("takeoverPanel.shadowReviewBeforeTakingControl")}</option>
                <option value="partial">{t("takeoverPanel.partialAcquireAndImportSelected")}</option>
                <option value="full">{t("takeoverPanel.fullTakeOverVerifiedDonor")}</option>
              </SelectInput>
            </FormField>
            <p className="text-meta text-ink-2">
              {target === "full"
                ? t("takeoverPanel.stopDonorAutomationFirstFull")
                : target === "partial"
                  ? t("takeoverPanel.chooseDestinationRootsAndSpecific")
                  : t("takeoverPanel.observeAndShadowSuppressExternal")}
            </p>
            {target === "partial" && (
              <fieldset className="grid gap-3 border-t border-rule pt-3" disabled={busy}>
                <legend className="text-ui font-medium">{t("takeoverPanel.partialTakeoverScope")}</legend>
                <FormField label={t("takeoverPanel.mediaDomain")} htmlFor="takeover-domain">
                  <SelectInput
                    id="takeover-domain"
                    value={scope.domain}
                    onChange={(event) => {
                      setScope({
                        version: 2,
                        domain: event.target.value as ScopeSelection["domain"],
                        rootFolderIds: [],
                        selections: [],
                      });
                      preview.reset();
                      transition.reset();
                    }}
                  >
                    {(Object.keys(DOMAIN_LABELS) as ScopeDomain[]).map((domain) => (
                      <option key={domain} value={domain}>
                        {DOMAIN_LABELS[domain]}
                      </option>
                    ))}
                  </SelectInput>
                </FormField>
                {scope.domain === "movie" && (
                  <FormField label={t("takeoverPanel.moviePilotSource")} htmlFor="takeover-movie-source">
                    <SelectInput id="takeover-movie-source" value={pilotType} onChange={(event) => {
                      setPilotType(event.target.value);
                      preview.reset();
                      transition.reset();
                    }}>
                      <option value="existing">{t("takeoverPanel.existingMovie")}</option>
                      <option value="seerr">{t("takeoverPanel.newSeerrMovie")}</option>
                    </SelectInput>
                  </FormField>
                )}
                {newMovieMode ? (
                  <>
                    <p className="text-meta text-ink-2">{t("takeoverPanel.seerrMovieInstructions")}</p>
                    <FormField label={t("takeoverPanel.seerrMovieTitle")} htmlFor="takeover-seerr-title">
                      <TextInput id="takeover-seerr-title" value={newMovie.title} maxLength={240}
                        onChange={(event) => editMovie({ title: event.target.value })} />
                    </FormField>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <FormField label={t("takeoverPanel.seerrMovieYear")} htmlFor="takeover-seerr-year">
                        <TextInput id="takeover-seerr-year" inputMode="numeric" maxLength={4} value={newMovie.year}
                          onChange={(event) => editMovie({ year: event.target.value })} />
                      </FormField>
                      <FormField label="TMDB ID" htmlFor="takeover-seerr-tmdb">
                        <TextInput id="takeover-seerr-tmdb" inputMode="numeric" value={newMovie.tmdbId}
                          onChange={(event) => editMovie({ tmdbId: event.target.value })} />
                      </FormField>
                    </div>
                    <FormField label={t("takeoverPanel.seerrMovieProfile")} htmlFor="takeover-seerr-profile">
                      <SelectInput id="takeover-seerr-profile" value={newMovie.qualityProfileId}
                        onChange={(event) => editMovie({ qualityProfileId: event.target.value })}>
                        <option value="">{t("takeoverPanel.selectSeerrMovieProfile")}</option>
                        {movieProfiles.map((profile) => (
                          <option key={profile.qualityProfileId} value={profile.qualityProfileId}>
                            {profile.name} · {profile.path}
                          </option>
                        ))}
                      </SelectInput>
                    </FormField>
                    {movieProfiles.length === 0 && (
                      <p className="text-meta text-ink-2">{t("takeoverPanel.noSeerrMovieProfiles")}</p>
                    )}
                  </>
                ) : (
                <>
                <p className="text-meta text-ink-2">{t("takeoverPanel.selectRegisteredDestinationRootsTheir", { value: scope.domain === "book" || scope.domain === "audiobook" ? t("takeoverPanel.bookAndAudiobookScopesNeed") : "" })}
                </p>
                {(control.evidenceChoices.roots ?? []).filter(
                  (root) => !root.domain || root.domain === scope.domain
                ).length === 0 ? (
                  <p className="text-meta text-ink-2">{t("takeoverPanel.noRootsAreAvailableFor")}</p>
                ) : null}
                {(control.evidenceChoices.roots ?? [])
                  .filter((root) => !root.domain || root.domain === scope.domain)
                  .map((root) => (
                    <label key={root.id} className="flex items-start gap-2 text-meta">
                      <input
                        type="checkbox"
                        checked={scope.rootFolderIds.includes(root.id)}
                        onChange={(event) => {
                          setScope((current) => ({
                            ...current,
                            selections: [],
                            rootFolderIds: event.target.checked
                              ? [...current.rootFolderIds, root.id]
                              : current.rootFolderIds.filter((id) => id !== root.id),
                          }));
                          preview.reset();
                          transition.reset();
                        }}
                      />
                      <span className="min-w-0 break-all">{root.path}</span>
                    </label>
                  ))}
                <PilotScopePicker
                  key={`${scope.domain}:${[...scope.rootFolderIds].sort().join(",")}`}
                  scope={scope}
                  onChange={(selections) => {
                    setScope((current) => ({ ...current, selections }));
                    preview.reset();
                    transition.reset();
                  }}
                />
                </>
                )}
              </fieldset>
            )}
            {(target === "full" || target === "partial") && (
              <div className="grid gap-4">
                {target === "full" && (
                  <>
                    <p className="text-meta text-ink-2">
                      {t("keptSources.takeoverHint")}{" "}
                      <a href="#kept-sources" className="text-link underline">{t("keptSources.title")}</a>
                    </p>
                    {reportChoices(
                      "configurationReportIds",
                      t("residual.configuration_evidence_ec2a66"),
                      control.evidenceChoices.configurationReports
                    )}
                    {reportChoices(
                      "fileReportIds",
                      t("residual.file_reconciliation_evidence_3a15f5"),
                      control.evidenceChoices.fileReports
                    )}
                  </>
                )}
                <FormField label={t("takeoverPanel.preCutoverBackup")} htmlFor="takeover-backup">
                  <SelectInput
                    id="takeover-backup"
                    value={evidence.backupName}
                    disabled={busy}
                    onChange={(event) => updateEvidence({ backupName: event.target.value })}
                  >
                    <option value="">{t("takeoverPanel.selectABackupToVerify")}</option>
                    {control.evidenceChoices.backups.map((backup) => (
                      <option key={backup.name} value={backup.name}>
                        {formatDateTime(backup.createdAt)} · {backup.name}
                      </option>
                    ))}
                  </SelectInput>
                </FormField>
                <div className="grid gap-2">
                  <Button disabled={busy} onClick={() => backup.mutate()}>
                    {backup.isPending ? t("takeoverPanel.creatingRecoverySnapshot") : t("takeoverPanel.createRecoveryBackup")}
                  </Button>
                  <p className="text-meta text-ink-2">{t("takeoverPanel.createsADatabaseSnapshotIn")}</p>
                  {backup.isSuccess && (
                    <p role="status" className="text-meta">{t("takeoverPanel.recoveryBackupCreatedAndSelected")}</p>
                  )}
                </div>
                <label className="flex items-start gap-2 text-ui">
                  <input
                    type="checkbox"
                    checked={evidence.donorsStopped}
                    disabled={busy}
                    onChange={(event) => updateEvidence({ donorsStopped: event.target.checked })}
                  />
                  <span>{t(target === "partial" ? "takeoverPanel.donorExcludedFromScope" : "takeoverPanel.iHaveStoppedTheDonor")}</span>
                </label>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy || (target === "partial" && (newMovieMode ? !canReviewMovie : !scope.selections?.length))}
                onClick={() => preview.mutate()}
              >
                {preview.isPending ? t("takeoverPanel.checkingEvidence") : t("takeoverPanel.previewTransition")}
              </Button>
            </div>
            {preview.data && (
              <div className="grid gap-2 border-l-2 border-info pl-3" role="status">
                {preview.data.blockers.length > 0 ? (
                  <>
                    <p className="text-ui font-medium">{t("takeoverPanel.resolveBeforeContinuing")}</p>
                    <ul className="list-disc pl-5 text-ui">
                      {preview.data.blockers.map((blocker) => (
                        <li key={blocker}>{blocker}</li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <>
                    <p className="text-ui">{t("takeoverPanel.readyToEnterEvidenceWill", { target: preview.data.target })}</p>
                    {/* SN112: advice before Observe is lifted; the apply button below is unchanged. */}
                    {releasesObserve(control.state.mode, preview.data.target) && (
                      <ObserveReleasePreview partial={preview.data.target === "partial"} />
                    )}
                    <Button
                      variant="primary"
                      disabled={busy || preview.data.expectedVersion !== control.state.version}
                      onClick={() => transition.mutate()}
                    >
                      {transition.isPending
                        ? t("takeoverPanel.applying")
                        : t("takeoverPanel.applyTransition", { target: preview.data.target })}
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
        </details>
        {error && (
          <p role="alert" className="text-ui text-danger">
            {error.message}
          </p>
        )}
        <p className="text-meta text-ink-2">{t("takeoverPanel.returningToObserveStopsNew")}</p>
      </div>
    </Panel>
  );
}

interface ScopedResource {
  resourceRef: string;
  representationSlot: string;
  title: string;
}
const resourceKey = (item: ScopedResource) =>
  JSON.stringify([item.resourceRef, item.representationSlot]);

type PackMode = "0" | "1" | "multi";
interface Candidate extends ScopedResource {
  /** multi-season candidates: the contiguous monitored run the picker may narrow */
  seasons?: number[];
  /** monitored episodes per season number (multi-season candidates) */
  episodesBySeason?: Record<string, number>;
}
const PICKER_HINTS: Record<ScopeDomain, string> = {
  get movie() { return t("takeoverPanel.chooseEachFilmAndQuality"); },
  get series() { return t("takeoverPanel.chooseEachEpisodeSeasonPack"); },
  get music() { return t("takeoverPanel.chooseEachPreparedRenditionCovered"); },
  get book() { return t("takeoverPanel.chooseEachEditionAndIntended"); },
  get audiobook() { return t("takeoverPanel.chooseEachAudiobookEditionAn"); },
};

function PilotScopePicker({
  scope,
  onChange,
}: {
  scope: ScopeSelection;
  onChange: (selected: NonNullable<ScopeSelection["selections"]>) => void;
}) {
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  // packs are reviewed as their own explicit selections (2026-10-26 / 2026-10-29 owner decisions)
  const [packs, setPacks] = useState<PackMode>("0");
  const [ranges, setRanges] = useState<Record<string, [number, number]>>({});
  const find = () => {
    setSearch(q.trim());
    setOffset(0);
  };
  const [labels, setLabels] = useState<Record<string, string>>({});
  const selected = scope.selections ?? [];
  const roots = [...scope.rootFolderIds].sort().join(",");
  const packMode: PackMode = scope.domain === "series" ? packs : "0";
  const pageSize = packMode !== "0" || V3_DOMAINS.includes(scope.domain) ? 25 : 100;
  const choices = useQuery({
    queryKey: ["pilot-scope-candidates", scope.domain, roots, search, offset, packMode],
    queryFn: () =>
      api<{ items: Candidate[]; nextOffset: number | null }>(
        `/migration/takeover/resources?${new URLSearchParams({ domain: scope.domain, roots, q: search, offset: String(offset), packs: packMode })}`
      ),
    enabled: roots.length > 0,
  });
  const toggle = (resourceRef: string, slotKey: string, title: string, checked: boolean) => {
    setLabels((current) => ({ ...current, [`${resourceRef}/${slotKey}`]: title }));
    onChange(
      checked
        ? [...selected, { resourceRef, slotKey }]
        : selected.filter((s) => s.resourceRef !== resourceRef || s.slotKey !== slotKey)
    );
  };
  return (
    <div className="space-y-3 border-t border-rule pt-3">
      <p className="text-ui font-medium">{t("takeoverPanel.choosePilotItemsAndRepresentations", { length: selected.length })}</p>
      <p className="text-meta text-ink-2">{t("takeoverPanel.selectingARootAloneGrants", { value: PICKER_HINTS[scope.domain] })}
      </p>
      <FormField
        label={t("takeoverPanel.find", { toLowerCase: DOMAIN_LABELS[scope.domain].toLowerCase() })}
        htmlFor="pilot-item-search"
      >
        <TextInput
          id="pilot-item-search"
          value={q}
          maxLength={160}
          onChange={(event) => setQ(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              find();
            }
          }}
        />
      </FormField>
      {scope.domain === "series" && (
        <FormField label={t("takeoverPanel.seriesUnit")} htmlFor="pilot-pack-mode">
          <SelectInput
            id="pilot-pack-mode"
            value={packs}
            onChange={(event) => {
              setPacks(event.target.value as PackMode);
              setOffset(0);
            }}
          >
            <option value="0">{t("takeoverPanel.singleEpisodes")}</option>
            <option value="1">{t("takeoverPanel.seasonPacks")}</option>
            <option value="multi">{t("takeoverPanel.multiSeasonPacksAdoptionAnd")}</option>
          </SelectInput>
        </FormField>
      )}
      {packMode !== "0" && (
        <p className="text-meta text-ink-2">
          {t("takeoverPanel.episodesThatAlreadyHaveA", { value: packMode === "1" ? t("takeoverPanel.seasonPacksOneDownloadFor") : t("takeoverPanel.multiSeasonPacksCoverTwo") })}</p>
      )}
      <Button disabled={!roots} onClick={find}>{t("takeoverPanel.findEligibleItems")}</Button>
      {!roots ? (
        <p className="text-meta text-ink-2">{t("takeoverPanel.chooseAtLeastOneDestination")}</p>
      ) : choices.isPending ? (
        <p role="status">{t("takeoverPanel.loadingEligibleRepresentations")}</p>
      ) : choices.isError ? (
        <div>
          <p role="alert" className="text-danger">
            {choices.error.message}
          </p>
          <Button disabled={choices.isFetching} onClick={() => void choices.refetch()}>{t("takeoverPanel.retryLoadingPilotCandidates")}</Button>
        </div>
      ) : (
        <>
          <p className="text-meta text-ink-2">{t("takeoverPanel.pageEachPageChecksUp", { offset: offset / pageSize + 1, pageSize })}</p>
          {(choices.data?.items ?? []).map((item) => {
            const key = `${item.resourceRef}/${item.representationSlot}`;
            if (item.seasons && item.seasons.length >= 2) {
              const seriesId = item.resourceRef.split(":")[1]!;
              const [first, last] = ranges[key] ?? [item.seasons[0]!, item.seasons.at(-1)!];
              const ref = `seasons:${seriesId}:${first}-${last}`;
              const episodeCount = item.episodesBySeason
                ? item.seasons
                    .filter((season) => season >= first && season <= last)
                    .reduce(
                      (sum, season) => sum + (item.episodesBySeason?.[String(season)] ?? 0),
                      0
                    )
                : null;
              const chosen = selected.some(
                (s) => s.resourceRef === ref && s.slotKey === item.representationSlot
              );
              const id = `pilot-range-${seriesId}-${item.representationSlot}`;
              return (
                <fieldset key={key} className="grid gap-2 border-l-2 border-rule pl-3 text-ui">
                  <legend>{item.title}</legend>
                  <div className="flex flex-wrap items-end gap-2">
                    <FormField label={t("takeoverPanel.firstSeason")} htmlFor={`${id}-first`}>
                      <SelectInput
                        id={`${id}-first`}
                        value={String(first)}
                        onChange={(event) =>
                          setRanges((current) => ({
                            ...current,
                            [key]: [
                              Number(event.target.value),
                              Math.max(last, Number(event.target.value) + 1),
                            ],
                          }))
                        }
                      >
                        {item.seasons.slice(0, -1).map((season) => (
                          <option key={season} value={season}>{t("takeoverPanel.season", { season })}
                          </option>
                        ))}
                      </SelectInput>
                    </FormField>
                    <FormField label={t("takeoverPanel.lastSeason")} htmlFor={`${id}-last`}>
                      <SelectInput
                        id={`${id}-last`}
                        value={String(last)}
                        onChange={(event) =>
                          setRanges((current) => ({
                            ...current,
                            [key]: [first, Number(event.target.value)],
                          }))
                        }
                      >
                        {item.seasons
                          .filter((season) => season > first)
                          .map((season) => (
                            <option key={season} value={season}>{t("takeoverPanel.season", { season })}
                            </option>
                          ))}
                      </SelectInput>
                    </FormField>
                    {episodeCount !== null ? (
                      <p className="self-center text-meta text-ink-2" aria-live="polite">{(Boolean(episodeCount === 1) ? t("takeoverPanel.seasonsMonitoredEpisode", { first, last, episodeCount }) : t("takeoverPanel.seasonsMonitoredEpisodes", { first, last, episodeCount }))}
                      </p>
                    ) : null}
                    <Button
                      disabled={!chosen && selected.length >= 100}
                      onClick={() =>
                        toggle(
                          ref,
                          item.representationSlot,
                          t("residual.value0_seasons_value1_value2_pack_value3_value4_89e7cb", { value0: item.title.split(" · ")[0], value1: first, value2: last, value3: episodeCount !== null ? t("residual.value0_episodes_d97b11", { value0: episodeCount }) : "", value4: item.representationSlot }),
                          !chosen
                        )
                      }
                    >
                      {chosen ? t("takeoverPanel.removeSeasons", { first, last }) : t("takeoverPanel.addSeasons", { first, last })}
                    </Button>
                  </div>
                </fieldset>
              );
            }
            const checked = selected.some(
              (s) => s.resourceRef === item.resourceRef && s.slotKey === item.representationSlot
            );
            return (
              <label key={key} className="flex items-start gap-2 text-ui">
                <input
                  type="checkbox"
                  className="mt-1 accent-accent"
                  checked={checked}
                  disabled={!checked && selected.length >= 100}
                  onChange={(event) =>
                    toggle(
                      item.resourceRef,
                      item.representationSlot,
                      item.title,
                      event.target.checked
                    )
                  }
                />
                <span>{item.title}</span>
              </label>
            );
          })}
          {choices.data?.items.length === 0 ? (
            <p className="text-meta text-ink-2">{t("takeoverPanel.noEligibleRepresentationsOnThis")}</p>
          ) : null}
        </>
      )}
      {roots ? (
        <div className="flex flex-wrap items-center gap-2" aria-label={t("takeoverPanel.pilotItemPages")}>
          <Button
            disabled={offset === 0 || choices.isFetching}
            onClick={() => setOffset((current) => Math.max(0, current - pageSize))}
          >{t("takeoverPanel.previousPage")}</Button>
          <Button
            disabled={choices.isFetching || choices.isError || choices.data?.nextOffset == null}
            onClick={() => {
              if (choices.data?.nextOffset != null) setOffset(choices.data.nextOffset);
            }}
          >{t("takeoverPanel.nextPage")}</Button>
        </div>
      ) : null}
      {selected.length > 0 ? (
        <div className="space-y-2">
          <p className="text-meta font-medium">{t("takeoverPanel.selectedForThisPreview")}</p>
          {selected.map((selection) => {
            const key = `${selection.resourceRef}/${selection.slotKey}`;
            const label = labels[key] ?? t("takeoverPanel.selectedRepresentation");
            return (
              <div key={key} className="flex items-center justify-between gap-2 text-meta">
                <span>{label}</span>
                <Button
                  aria-label={t("takeoverPanel.remove2", { label })}
                  onClick={() => onChange(selected.filter((s) => s !== selection))}
                >{t("takeoverPanel.remove")}</Button>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function PartialAcquisition({
  version,
  scope,
  disabled,
}: {
  version: number;
  scope: ScopeSelection | undefined;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(filter.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [filter]);
  const resources = useQuery({
    queryKey: ["migration-takeover-resources", version, query],
    queryFn: () =>
      api<{ items: ScopedResource[] }>(
        `/migration/takeover/resources?q=${encodeURIComponent(query)}`
      ),
  });
  const [selectedKey, setSelectedKey] = useState("");
  // multi-season packs are adoption/import only and Music/Book/Audiobook units acquire through
  // their own domain flows; this control searches movie, episode and single-season units
  const searchable = scope?.domain === "movie" || scope?.domain === "series" || !scope;
  const items = (resources.data?.items ?? []).filter(
    (item) => searchable && !item.resourceRef.startsWith("seasons:")
  );
  const adoptionOnly = (resources.data?.items ?? []).length - items.length;
  const visible = items;
  const selected = visible.find((item) => resourceKey(item) === selectedKey);
  const acquire = useMutation({
    mutationFn: async () => {
      if (!selected || !resources.isSuccess)
        throw new Error(t("takeoverPanel.selectAnEligibleMonitoredItem"));
      return api<{ enqueued: boolean; reason?: string }>("/migration/takeover/acquire", {
        method: "POST",
        body: JSON.stringify({
          resourceRef: selected.resourceRef,
          representationSlot: selected.representationSlot,
        }),
      });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["migration-takeover-resources"] });
    },
  });
  return (
    <section
      aria-labelledby="partial-acquisition-title"
      className="grid gap-3 border-t border-rule pt-4"
    >
      <h3 id="partial-acquisition-title" className="text-ui font-semibold">{t("takeoverPanel.scopedAcquisition")}</h3>
      <p className="text-meta text-ink-2">
        {t("takeoverPanel.searchOneMonitoredRepresentationThe", { value: scope
          ? t("residual.value0_value1_value2_reviewed_root_s_aa2f27", { value0: DOMAIN_LABELS[scope.domain], value1: scope.version === 2 || scope.version === 3 ? t("residual.value0_selected_representation_s_5bc959", { value0: scope.selections?.length ?? 0 }) : t("residual.legacy_root_wide_scope_all_eligible_monitored_items_668802"), value2: scope.rootFolderIds.length })
          : "" })}</p>
      {scope && !searchable ? (
        <p className="text-meta text-ink-2">
          {scope.domain === "music"
            ? t("takeoverPanel.queueAReviewedMusicRendition")
            : t("takeoverPanel.searchAReviewedEditionFrom")}
        </p>
      ) : null}
      {adoptionOnly > 0 && searchable ? (
        <p className="text-meta text-ink-2">
          {t("takeoverPanel.reviewedMultiSeasonPackS", { adoptionOnly })}</p>
      ) : null}
      <FormField label={t("takeoverPanel.findAMonitoredItemBy")} htmlFor="partial-resource-filter">
        <TextInput
          id="partial-resource-filter"
          type="search"
          value={filter}
          maxLength={100}
          disabled={disabled || acquire.isPending}
          onChange={(event) => {
            setFilter(event.target.value);
            setSelectedKey("");
            acquire.reset();
          }}
        />
      </FormField>
      <p className="text-meta text-ink-2">{t("takeoverPanel.resultsAreLimitedTo100")}</p>
      {resources.isPending ? (
        <p role="status" className="text-meta">{t("takeoverPanel.loadingEligibleRepresentations")}</p>
      ) : resources.isError ? (
        <div>
          <p role="alert" className="text-meta text-danger">{t("takeoverPanel.eligibleRepresentationsCouldNotBe", { message: resources.error.message })}
          </p>
          <Button disabled={resources.isFetching} onClick={() => void resources.refetch()}>{t("takeoverPanel.retryLoadingEligibleRepresentations")}</Button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-meta text-ink-2">{t("takeoverPanel.noMonitoredRepresentationsAreCurrently")}</p>
      ) : (
        <>
          <FormField label={t("takeoverPanel.representationToSearch")} htmlFor="partial-resource">
            <SelectInput
              id="partial-resource"
              value={selected?.resourceRef ? selectedKey : ""}
              disabled={
                disabled || acquire.isPending || resources.isFetching || filter.trim() !== query
              }
              onChange={(event) => {
                setSelectedKey(event.target.value);
                acquire.reset();
              }}
            >
              <option value="">
                {visible.length ? t("takeoverPanel.selectARepresentation") : t("takeoverPanel.noMatchingRepresentations")}
              </option>
              {visible.map((item) => (
                <option key={resourceKey(item)} value={resourceKey(item)}>
                  {item.title}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <Button
            disabled={
              disabled ||
              acquire.isPending ||
              resources.isFetching ||
              filter.trim() !== query ||
              !selected
            }
            onClick={() => acquire.mutate()}
          >
            {acquire.isPending ? t("takeoverPanel.requestingSearch") : t("takeoverPanel.searchSelectedRepresentation")}
          </Button>
        </>
      )}
      {acquire.isSuccess ? (
        <p role="status" className="text-meta">
          {acquire.data.enqueued === true
            ? t("takeoverPanel.searchQueuedCheckActivityFor")
            : t("takeoverPanel.searchWasNotQueued", { reason: applicationReason(acquire.data) ?? t("residual.review_the_current_runtime_mode_and_eligibility_2d276a") })}
        </p>
      ) : null}
      {acquire.isError ? (
        <p role="alert" className="text-meta text-danger">
          {acquire.error.message}
        </p>
      ) : null}
    </section>
  );
}
