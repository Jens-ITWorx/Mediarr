import { MediaServerCollections } from "../components/MediaServerCollections.js";
import { TraktWatchlistPanel } from "../components/TraktWatchlistPanel.js";
import { HomeAssistantMqttSettings } from "../components/HomeAssistantMqttSettings.js";
import { PlexMusicAccountSettings } from "../components/PlexMusicAccountSettings.js";
import { LastFmIntegrationEditor } from "../components/LastFmIntegrationEditor.js";
import { NavidromeIntegrationEditor } from "../components/NavidromeIntegrationEditor.js";
import { ReadingServerIntegrationEditor } from "../components/ReadingServerIntegrationEditor.js";
import { withReadableQueryData } from "../lib/cached-read.js";
import { DirtyFormActions } from "../components/DirtyFormActions.js";
import { Tooltip } from "../components/ui/Tooltip.js";
import { PlexLinkButton } from "../components/PlexLinkButton.js";
import { LibretroBoxartToggle } from "../components/LibretroBoxartToggle.js";
import { TraktPanel } from "../components/TraktPanel.js";
import { useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { IgdbCredentialsPanel } from "../components/IgdbCredentialsPanel.js";
import { IgdbBulkReview } from "../components/IgdbBulkReview.js";
import { MetadataProvidersPanel } from "../components/MetadataProvidersPanel.js";
import { AnimeMappingSettings } from "../components/AnimeMappingSettings.js";
import { TranscriptionSettings } from "../components/TranscriptionSettings.js";
import { TranscriptSearch } from "../components/TranscriptSearch.js";
import { NotificationCenter, type NotificationTarget } from "../components/NotificationCenter.js";
import { WebPushSettings } from "../components/WebPushSettings.js";
import { MediaServerInsights } from "../components/MediaServerInsights.js";
import {
  Button,
  DisclosureSection,
  EmptyState,
  FormField,
  LedgerRow,
  PageHeader,
  Panel,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  SecretInput,
} from "../components/ui/index.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { sweepLine, sweepSummary, type IntegrationSweepLine, type IntegrationTestResult } from "../lib/integration-sweep.js";
import { formatDateTime } from "../lib/format.js";
import { scanLine, type MediaServerScan } from "../lib/media-server-scan.js";
import { CALIBRE_DEFAULT_MAX_MIB, CALIBRE_MAX_MIB, calibreLibraryChoices, calibreMaxMiB } from "../lib/calibre-handoff.js";
import { issueTokenOnce } from "../lib/issued-token.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { confirmDestructive } from "../components/ConfirmHost.js";
import { useSettingsChangeReview } from "../components/SettingsChangeReview.js";
import { useWorkspaceTab, WorkspacePanel, WorkspaceTabBar, type WorkspaceTab } from "../components/WorkspaceTabs.js";
import { NOTIFICATION_FIELDS, NOTIFICATION_TARGET_CREATED_KEYS, type NotificationField, type NotificationKind } from "../lib/notification-fields.js";

interface IntegrationRow {
  id: string;
  kind: IntegrationKind;
  name: string;
  settings: Record<string, unknown>;
  revision?: string;
  enabled: boolean;
  lastHealth: { ok: boolean; version?: string; detail?: string } | null;
  lastHealthAt: string | null;
  status?: IntegrationStatus;
  /** ST079: the last scan Mediarr requested from this media server */
  lastScan?: MediaServerScan | null;
  /** RomM: the last platform rescan Mediarr asked for and RomM's answer */
  lastHandoff?: RommHandoff | null;
}

interface RommHandoff {
  at: string;
  state: "started" | "busy" | "no-worker" | "unsupported" | "no-matching-platform" | "failed";
  platforms: string[];
  unmatched: string[];
  detail: string | null;
}

/** RomM: one plain sentence for the last handoff, and the platforms RomM did not know. */
function RommHandoffLine({ integrationId, handoff, disabled, disabledReason }: { integrationId: string; handoff: RommHandoff | null | undefined; disabled: boolean; disabledReason: string }) {
  const qc = useQueryClient();
  const handOver = useMutation({
    mutationFn: () => api<{ jobId: string; platforms: string[] }>(`/integrations/${integrationId}/romm/handoff`, { method: "POST" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["integrations"] }),
  });
  const when = handoff ? formatDateTime(handoff.at) : "";
  const platforms = handoff?.platforms.join(", ") ?? "";
  const sentence = !handoff
    ? t("integrationsPage.rommNone")
    : handoff.state === "started"
      ? t("integrationsPage.rommStarted", { when, platforms })
      : handoff.state === "busy"
        ? t("integrationsPage.rommBusy", { when })
        : handoff.state === "no-worker"
          ? t("integrationsPage.rommNoWorker", { when })
          : handoff.state === "unsupported"
            ? t("integrationsPage.rommUnsupported", { when })
            : handoff.state === "no-matching-platform"
              ? t("integrationsPage.rommNoMatch", { when })
              : t("integrationsPage.rommFailed", { when, detail: handoff.detail ?? "" });
  const tone = !handoff || handoff.state === "started" ? "text-ink-3" : handoff.state === "failed" ? "text-danger" : "text-warning";
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <p className={`text-meta ${tone}`}>
        {sentence}
        {handoff && handoff.unmatched.length > 0 && <> {t("integrationsPage.rommUnmatched", { platforms: handoff.unmatched.join(", ") })}</>}
      </p>
      <Tooltip content={disabled ? disabledReason : undefined}><span className="inline-flex" tabIndex={disabled ? 0 : undefined}><Button onClick={() => handOver.mutate()} disabled={disabled || handOver.isPending}>
        {handOver.isPending ? t("integrationsPage.rommHandingOff") : t("integrationsPage.rommHandoff")}
      </Button></span></Tooltip>
      {handOver.isSuccess && <p role="status" className="text-meta text-success">{t("integrationsPage.rommHandoffQueued", { platforms: handOver.data.platforms.join(", ") })}</p>}
      {handOver.isError && <p role="alert" className="text-meta text-danger">{handOver.error.message}</p>}
    </div>
  );
}

/** The uniform per-integration status contract (TODO 318). */
interface IntegrationStatus {
  state: "healthy" | "failing" | "auth-failed" | "unknown" | "disabled";
  version: string | null;
  latencyMs: number | null;
  auth: "ok" | "rejected" | "unknown";
  checkedAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  capabilities: readonly string[];
}

const authLabel = (auth: IntegrationStatus["auth"]) =>
  t(auth === "ok" ? "ux.auth.accepted" : auth === "rejected" ? "ux.auth.rejected" : "ux.auth.notVerified");

function IntegrationStatusLine({ status }: { status: IntegrationStatus }) {
  const items: [string, string][] = [
    [t("ux.label.auth"), authLabel(status.auth)],
    [t("ux.label.latency"), status.latencyMs === null ? "—" : `${status.latencyMs} ms`],
    [t("podcastDetailPage.lastSuccess"), status.lastSuccessAt ? formatDateTime(status.lastSuccessAt) : "never"],
    [t("residual.last_failure_3fec49"), status.lastFailureAt ? formatDateTime(status.lastFailureAt) : "none"],
    [t("ux.label.capabilities"), status.capabilities.join(", ") || "—"],
  ];
  return (
    <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-meta">
      {items.map(([label, value]) => (
        <div key={label} className="flex gap-1">
          <dt className="text-ink-3">{label}</dt>
          <dd className="text-ink-2">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

type IntegrationKind = "seerr" | "tdarr" | "cross-seed" | "plex" | "jellyfin" | "emby" | "audiobookshelf" | "slskd" | "komga" | "kavita" | "navidrome" | "lastfm" | "romm" | "booklore" | "calibre";

interface ProviderDescriptor {
  label: string;
  description: string;
  credentialKey: "apiKey" | "token" | "password" | null;
  credentialLabel?: string;
  urlLabel?: string;
  supportsDetail: boolean;
  supportsRefreshAll?: boolean;
}

const PROVIDERS: Record<IntegrationKind, ProviderDescriptor> = {
  lastfm: { label: "Last.fm", get description() { return t("lastFmConfig.description"); }, credentialKey: "apiKey", supportsDetail: false },
  navidrome: { label: "Navidrome", get description() { return t("musicCountConfig.description"); }, credentialKey: "apiKey", supportsDetail: false },
  komga: { label: "Komga", get description() { return t("readerConfig.komgaDescription"); }, credentialKey: "apiKey", supportsDetail: false },
  kavita: { label: "Kavita", get description() { return t("readerConfig.kavitaDescription"); }, credentialKey: "apiKey", supportsDetail: false },
  booklore: { label: "BookLore", get description() { return t("readerRefresh.bookloreDescription"); }, credentialKey: "apiKey", get credentialLabel() { return t("readerRefresh.bookloreToken"); }, supportsDetail: true },
  calibre: { label: "Calibre", get description() { return t("calibreHandoff.description"); }, credentialKey: "password", get credentialLabel() { return t("calibreHandoff.password"); }, get urlLabel() { return t("calibreHandoff.url"); }, supportsDetail: true },
  seerr: {
    get label() { return t("integrationsPage.seerr"); },
    get description() { return t("integrationsPage.requestIntakeAndReconciliationWithout"); },
    credentialKey: "apiKey",
    get credentialLabel() { return t("integrationsPage.apiKey"); },
    supportsDetail: true,
  },
  tdarr: {
    get label() { return t("integrationsPage.tdarr"); },
    get description() { return t("integrationsPage.postProcessingAndRepresentationGeneratio"); },
    credentialKey: "apiKey",
    get credentialLabel() { return t("integrationsPage.apiKey"); },
    supportsDetail: true,
  },
  "cross-seed": {
    get label() { return t("integrationsPage.crossSeed"); },
    get description() { return t("integrationsPage.crossSeedDescription"); },
    credentialKey: "apiKey",
    get credentialLabel() { return t("integrationsPage.apiKey"); },
    supportsDetail: true,
  },
  plex: {
    get label() { return t("integrationsPage.plex"); },
    get description() { return t("integrationsPage.libraryDiscoveryMultiVersionReconciliati"); },
    credentialKey: "token",
    get credentialLabel() { return t("integrationsPage.plexToken"); },
    supportsDetail: true,
    supportsRefreshAll: true,
  },
  jellyfin: {
    get label() { return t("integrationsPage.jellyfin"); },
    get description() { return t("integrationsPage.libraryDiscoveryMultiVersionReconciliati"); },
    credentialKey: "token",
    get credentialLabel() { return t("integrationsPage.apiToken"); },
    supportsDetail: true,
    supportsRefreshAll: true,
  },
  emby: {
    get label() { return t("integrationsPage.emby"); },
    get description() { return t("integrationsPage.libraryDiscoveryMultiVersionReconciliati"); },
    credentialKey: "token",
    get credentialLabel() { return t("integrationsPage.apiToken"); },
    supportsDetail: true,
    supportsRefreshAll: true,
  },
  audiobookshelf: {
    get label() { return t("integrationsPage.audiobookshelf"); },
    get description() { return t("integrationsPage.publishCompletedAudiobookAndPodcast"); },
    credentialKey: "apiKey",
    get credentialLabel() { return t("integrationsPage.apiKey"); },
    supportsDetail: true,
  },
  romm: {
    label: "RomM",
    get description() { return t("integrationsPage.rommDescription"); },
    credentialKey: "apiKey",
    get credentialLabel() { return t("integrationsPage.rommToken"); },
    supportsDetail: false,
  },
  slskd: {
    label: "slskd / Soulseek",
    get description() { return t("integrationsPage.peerSearchAndIsolatedDownload"); },
    credentialKey: "apiKey",
    credentialLabel: "slskd API key",
    supportsDetail: true,
  },
};

const CONNECTION_KINDS = ["seerr", "tdarr", "cross-seed", "slskd", "romm"] as const satisfies readonly IntegrationKind[];
const MEDIA_SERVER_KINDS = ["plex", "jellyfin", "emby"] as const satisfies readonly IntegrationKind[];
const LISTENING_SERVER_KINDS = ["lastfm"] as const satisfies readonly IntegrationKind[];
const MUSIC_COUNT_SERVER_KINDS = ["navidrome"] as const satisfies readonly IntegrationKind[];
const READING_SERVER_KINDS = ["komga", "kavita", "booklore", "calibre"] as const satisfies readonly IntegrationKind[];
const PUBLISHER_KINDS = ["audiobookshelf"] as const satisfies readonly IntegrationKind[];

function textSetting(settings: Record<string, unknown>, key: string): string {
  const value = settings[key];
  if (typeof value !== "string") return "";
  return value === "[REDACTED]" ? "" : value;
}

function firstPathMapping(settings: Record<string, unknown>): Record<string, unknown> {
  const value = settings.pathMappings;
  return Array.isArray(value) && value[0] && typeof value[0] === "object"
    ? (value[0] as Record<string, unknown>)
    : {};
}

interface EditorDraft {
  name: string;
  url: string;
  credential: string;
  enabled: boolean;
  libraryId: string;
  /** Jellyfin/Emby user whose watched state is read (TODO 334) */
  userId: string;
  mediarrPath: string;
  externalPath: string;
  remotePrefix: string;
  /** slskd: take the key an administrator prepared on the server */
  preparedKey: boolean;
  localPrefix: string;
  /** Calibre: Content Server user (Basic auth), upload size cap and the owner's opt-in */
  username: string;
  maxSizeMiB: string;
  addAfterImport: boolean;
  /** Tdarr secondary representation (TODO 49) */
  secondary: { libraryId: string; slotKey: string; stageDir: string; tdarrStageDir: string; outputDir: string; auto: boolean;
  };
}

function secondaryDraft(settings: Record<string, unknown>): EditorDraft["secondary"] {
  const raw = (settings.secondary ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : "");
  return {
    libraryId: text("libraryId"),
    slotKey: text("slotKey"),
    stageDir: text("stageDir"),
    tdarrStageDir: text("tdarrStageDir"),
    outputDir: text("outputDir"),
    auto: raw.auto === true,
  };
}

function draftFor(kind: IntegrationKind, row?: IntegrationRow): EditorDraft {
  const mapping = firstPathMapping(row?.settings ?? {});
  return {
    name: row?.name ?? PROVIDERS[kind].label,
    url: textSetting(row?.settings ?? {}, "url"),
    credential: "",
    enabled: row?.enabled ?? true,
    libraryId: textSetting(row?.settings ?? {}, "libraryId"),
    userId: textSetting(row?.settings ?? {}, "userId"),
    mediarrPath: typeof mapping.mediarrPath === "string" ? mapping.mediarrPath : "",
    externalPath:
      typeof mapping.absPath === "string"
        ? mapping.absPath
        : typeof mapping.serverPath === "string"
          ? mapping.serverPath
          : "",
    preparedKey: false,
    remotePrefix: typeof mapping.remotePrefix === "string" ? mapping.remotePrefix : "",
    localPrefix: typeof mapping.localPrefix === "string" ? mapping.localPrefix : "",
    username: textSetting(row?.settings ?? {}, "username"),
    maxSizeMiB: typeof row?.settings.maxSizeMiB === "number" ? String(row.settings.maxSizeMiB) : String(CALIBRE_DEFAULT_MAX_MIB),
    addAfterImport: row?.settings.addAfterImport === true,
    secondary: secondaryDraft(row?.settings ?? {}),
  };
}

type IntegrationEditorProps = { kind: IntegrationKind; row?: IntegrationRow; effectsDisabled: boolean; disabledReason: string; onDone?: () => void; onProtectedChange?: (protectedState: boolean) => void; preparePlex?: boolean };
function IntegrationEditor(props: IntegrationEditorProps) {
  if (props.kind === "lastfm") return <LastFmIntegrationEditor {...props} />;
  if (props.kind === "navidrome") return <NavidromeIntegrationEditor {...props} />;
  if (props.kind === "komga" || props.kind === "kavita") return <ReadingServerIntegrationEditor {...props} kind={props.kind} />;
  return <GenericIntegrationEditor {...props} />;
}

function GenericIntegrationEditor({
  kind,
  row,
  effectsDisabled,
  disabledReason,
  onDone,
  preparePlex,
}: IntegrationEditorProps) {
  const descriptor = PROVIDERS[kind];
  const qc = useQueryClient();
  const [draft, setDraft] = useState<EditorDraft>(() => draftFor(kind, row));
  const [actionBaseline] = useState(() => JSON.stringify(draftFor(kind, row)));
  const editing = Boolean(row);
  const mediaServer = (MEDIA_SERVER_KINDS as readonly IntegrationKind[]).includes(kind);
  const canPreview = mediaServer && !editing;
  const canPrepare = preparePlex && kind === "plex" && !editing;
  const [verifiedPaths, setVerifiedPaths] = useState<{ mediarrPath: string; serverPath: string }[]>([]);
  const prepare = useMutation({
    retry: false,
    gcTime: 0,
    mutationFn: async () => {
      if (!canPrepare || !verifiedPaths.length) throw new Error(t("integrationsPage.plexPreparationFailed"));
      return api<{ id: string; backup: string }>("/migration/daily-services", {
        method: "POST",
        body: JSON.stringify({ kind: "plex", url: draft.url.trim(), token: draft.credential.trim(), pathMappings: verifiedPaths }),
      });
    },
    onSuccess: async () => {
      setVerifiedPaths([]);
      setDraft(draftFor(kind));
      preview.reset();
      await qc.invalidateQueries({ queryKey: ["integrations"] });
    },
  });
  const previewFieldsDisabled = (effectsDisabled && !canPreview) || prepare.isPending;
  const hasLocalPath = Boolean(draft.mediarrPath.trim());
  const hasServerPath = Boolean(draft.externalPath.trim());
  const preview = useMutation({
    gcTime: 0,
    mutationFn: () => api<{ roots: { path: string; domain: string; label: string | null; state: "covered" | "partial" | "unlinked" | "wrong-kind" }[] }>("/integrations/media-server/preview", {
      method: "POST",
      body: JSON.stringify({
        kind,
        url: draft.url.trim(),
        token: draft.credential.trim(),
        ...(hasLocalPath && hasServerPath ? { pathMapping: {
          mediarrPath: draft.mediarrPath.trim(),
          serverPath: draft.externalPath.trim(),
        } } : {}),
      }),
    }),
  });
  const set = <K extends keyof EditorDraft>(key: K, value: EditorDraft[K]) => {
    if (key === "url" || key === "credential" || key === "mediarrPath" || key === "externalPath") preview.reset();
    if (key === "url" || key === "credential") setVerifiedPaths([]);
    prepare.reset();
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const save = useMutation({
    mutationFn: () => {
      const settings: Record<string, unknown> = { url: draft.url.trim() };
      if (descriptor.credentialKey && draft.credential.trim()) {
        settings[descriptor.credentialKey] = draft.credential.trim();
      } else if (descriptor.credentialKey && row?.settings[descriptor.credentialKey]) {
        // Blank means keep the saved credential. Only the redacted marker is in readback;
        // the server resolves it against its sealed settings when applying the edit.
        settings[descriptor.credentialKey] = row.settings[descriptor.credentialKey];
      }
      if (kind === "tdarr" && draft.libraryId.trim()) settings.libraryId = draft.libraryId.trim();
      if ((kind === "jellyfin" || kind === "emby") && draft.userId.trim()) settings.userId = draft.userId.trim();
      if (kind === "tdarr" && draft.secondary.libraryId.trim() && draft.secondary.slotKey.trim()) {
        settings.secondary = {
          libraryId: draft.secondary.libraryId.trim(),
          slotKey: draft.secondary.slotKey.trim(),
          stageDir: draft.secondary.stageDir.trim(),
          tdarrStageDir: draft.secondary.tdarrStageDir.trim(),
          outputDir: draft.secondary.outputDir.trim(),
          auto: draft.secondary.auto,
        };
      }
      if (kind === "audiobookshelf") {
        settings.pathMappings = [{ mediarrPath: draft.mediarrPath.trim(), absPath: draft.externalPath.trim() }, ...(Array.isArray(row?.settings.pathMappings) ? row.settings.pathMappings.slice(1) : [])];
      }
      if (kind === "calibre") {
        // the library id stays blank for the server's default library
        settings.username = draft.username.trim();
        settings.libraryId = draft.libraryId.trim();
        settings.maxSizeMiB = calibreMaxMiB(draft.maxSizeMiB) ?? CALIBRE_DEFAULT_MAX_MIB;
        settings.addAfterImport = draft.addAfterImport;
      }
      if (kind === "booklore") {
        // optional: how BookLore sees Mediarr's library, so the refresh finds the right library
        if (draft.mediarrPath.trim() && draft.externalPath.trim())
          settings.pathMappings = [{ mediarrPath: draft.mediarrPath.trim(), serverPath: draft.externalPath.trim() }];
        else settings.pathMappings = [];
      }
      if (mediaServer) {
        // optional: how the server sees Mediarr's library, for the drift check (TODO 339)
        const stored = Array.isArray(row?.settings.pathMappings) ? row.settings.pathMappings : null;
        if (draft.mediarrPath.trim() && draft.externalPath.trim())
          settings.pathMappings = [{ mediarrPath: draft.mediarrPath.trim(), serverPath: draft.externalPath.trim() }, ...(stored?.slice(1) ?? [])];
        else if (stored) settings.pathMappings = stored.slice(1);
      }
      if (kind === "slskd") {
        settings.pathMappings = [{ remotePrefix: draft.remotePrefix.trim(), localPrefix: draft.localPrefix.trim() }, ...(Array.isArray(row?.settings.pathMappings) ? row.settings.pathMappings.slice(1) : [])];
      }
      const payload = {
        name: draft.name.trim(), settings, enabled: draft.enabled,
        ...(kind === "slskd" && draft.preparedKey ? { preparedAccount: true as const } : {}),
      };
      return api(editing ? `/integrations/${row!.id}` : "/integrations", {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify(editing ? payload : { kind, ...payload }),
      });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["integrations"] });
      if (editing) onDone?.();
      else {
        preview.reset();
        setDraft(draftFor(kind));
      }
    },
  });

  const mappingMissing = kind === "audiobookshelf"
    ? !draft.mediarrPath.trim() || !draft.externalPath.trim()
    : kind === "slskd"
      ? !draft.remotePrefix.trim() || !draft.localPrefix.trim()
      : kind === "calibre"
        ? calibreMaxMiB(draft.maxSizeMiB) === null
        : (mediaServer || kind === "booklore") && hasLocalPath !== hasServerPath;
  const calibreLibraries = useQuery({
    queryKey: ["integration-detail", row?.id],
    queryFn: () => api<Record<string, unknown>>(`/integrations/${row!.id}/detail`),
    enabled: kind === "calibre" && Boolean(row),
    retry: false,
  });
  const calibreChoices = calibreLibraryChoices(calibreLibraries.data);

  return (
    <form
      className="grid gap-4"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!effectsDisabled && draft.name.trim() && draft.url.trim() && !mappingMissing) save.mutate();
      }}
    >
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <FormField label={t("integrationsPage.name")} htmlFor={`${row?.id ?? kind}-name`}>
          <TextInput id={`${row?.id ?? kind}-name`} value={draft.name} onChange={(event) => set("name", event.target.value)} disabled={effectsDisabled} />
        </FormField>
        <FormField label={descriptor.urlLabel ?? t("integrationsPage.serverUrl")} htmlFor={`${row?.id ?? kind}-url`} hint={t("integrationsPage.useTheAddressVisibleFrom")}>
          <TextInput id={`${row?.id ?? kind}-url`} type="url" value={draft.url} onChange={(event) => set("url", event.target.value)} placeholder="http://host:port" disabled={previewFieldsDisabled} />
        </FormField>
        {descriptor.credentialKey ? (
          <FormField label={descriptor.credentialLabel ?? t("integrationsPage.credential")} htmlFor={`${row?.id ?? kind}-credential`} hint={editing ? t("integrationsPage.leaveBlankToKeepThe") : t("integrationsPage.storedEncryptedAndNeverReturned")}>
            <SecretInput id={`${row?.id ?? kind}-credential`} autoComplete="off" value={draft.credential} onChange={(event) => set("credential", event.target.value)} placeholder={editing ? t("integrationsPage.storedUnchanged") : t("integrationsPage.credential")} disabled={previewFieldsDisabled} />
          </FormField>
        ) : (
          <div />
        )}
        <div className="flex items-end pb-1">
          <Toggle id={`${row?.id ?? kind}-enabled`} label={t("integrationsPage.enabled")} checked={draft.enabled} onChange={(value) => set("enabled", value)} disabled={effectsDisabled} />
        </div>
      </div>

      {(kind === "jellyfin" || kind === "emby") && (
        <FormField label={t("integrationsPage.userIdForWatchedState")} htmlFor={`${row?.id ?? kind}-user`} hint={t("integrationsPage.optionalAnApiKeyCarries")}>
          <TextInput id={`${row?.id ?? kind}-user`} value={draft.userId} onChange={(event) => set("userId", event.target.value)} disabled={effectsDisabled} />
        </FormField>
      )}
      {kind === "tdarr" && (
        <FormField label={t("integrationsPage.tdarrLibraryId")} htmlFor={`${row?.id ?? kind}-library`} hint={t("integrationsPage.optionalLeaveBlankWhenScans")}>
          <TextInput id={`${row?.id ?? kind}-library`} value={draft.libraryId} onChange={(event) => set("libraryId", event.target.value)} disabled={effectsDisabled} />
        </FormField>
      )}
      {kind === "tdarr" && (
        <fieldset className="grid gap-3 rounded-control border border-rule p-3 md:grid-cols-2">
          <legend className="px-1 text-ui font-medium">{t("integrationsPage.secondaryVersionsOptional")}</legend>
          <p className="text-meta text-ink-3 md:col-span-2">{t("integrationsPage.tdarrCanMakeASecond")}</p>
          {(
            [
              ["libraryId", t("residual.tdarr_library_id_folder_to_folder_24181f"), "e.g. Mk2VMvFEw"],
              ["slotKey", t("residual.representation_slot_to_fill_f39b5a"), "e.g. compat"],
              ["stageDir", t("residual.staging_folder_as_mediarr_sees_it_5e5acc"), "/data/tdarr-stage"],
              ["tdarrStageDir", t("residual.the_same_folder_as_tdarr_sees_it_b91668"), "/mnt/mediarr-stage"],
              ["outputDir", t("residual.tdarr_output_folder_as_mediarr_sees_it_b556ac"), "/data/tdarr-out"],
            ] as const
          ).map(([key, label, placeholder]) => (
            <FormField key={key} label={label} htmlFor={`${row?.id ?? kind}-secondary-${key}`}>
              <TextInput id={`${row?.id ?? kind}-secondary-${key}`} value={draft.secondary[key]} placeholder={placeholder} onChange={(event) => set("secondary", { ...draft.secondary, [key]: event.target.value })} disabled={effectsDisabled} />
            </FormField>
          ))}
          <Toggle id={`${row?.id ?? kind}-secondary-auto`} label={t("integrationsPage.makeVersionsAutomaticallyForMovies")} checked={draft.secondary.auto} onChange={(value) => set("secondary", { ...draft.secondary, auto: value })} disabled={effectsDisabled} />
        </fieldset>
      )}
      {kind === "audiobookshelf" && (
        <div className="grid gap-3 md:grid-cols-2">
          <FormField label={t("integrationsPage.mediarrPath")} htmlFor={`${row?.id ?? kind}-mediarr-path`} hint={t("integrationsPage.stableLibraryPathAsMediarr")}>
            <TextInput id={`${row?.id ?? kind}-mediarr-path`} value={draft.mediarrPath} onChange={(event) => set("mediarrPath", event.target.value)} placeholder="/media/audiobooks" disabled={effectsDisabled} />
          </FormField>
          <FormField label={t("integrationsPage.audiobookshelfPath")} htmlFor={`${row?.id ?? kind}-external-path`} hint={t("integrationsPage.theSameFilesAsVisible")}>
            <TextInput id={`${row?.id ?? kind}-external-path`} value={draft.externalPath} onChange={(event) => set("externalPath", event.target.value)} placeholder="/audiobooks" disabled={effectsDisabled} />
          </FormField>
        </div>
      )}
      {mediaServer && (
        <div className="grid gap-3 md:grid-cols-2">
          <FormField label={t("integrationsPage.mediarrPathOptional")} htmlFor={`${row?.id ?? kind}-mediarr-path`} hint={t("integrationsPage.onlyWhenTheServerSees")}>
            <TextInput id={`${row?.id ?? kind}-mediarr-path`} value={draft.mediarrPath} onChange={(event) => set("mediarrPath", event.target.value)} placeholder="/media/Films" disabled={previewFieldsDisabled} />
          </FormField>
          <FormField label={t("integrationsPage.pathOptional", { label: descriptor.label })} htmlFor={`${row?.id ?? kind}-external-path`} hint={t("integrationsPage.theSameFolderAsThe")}>
            <TextInput id={`${row?.id ?? kind}-external-path`} value={draft.externalPath} onChange={(event) => set("externalPath", event.target.value)} placeholder="/data/movies" disabled={previewFieldsDisabled} />
          </FormField>
        </div>
      )}
      {kind === "calibre" && (
        <div className="grid gap-3 md:grid-cols-2">
          <p className="text-meta text-ink-3 md:col-span-2">{t("calibreHandoff.help")}</p>
          <FormField label={t("calibreHandoff.username")} htmlFor={`${row?.id ?? kind}-username`} hint={t("calibreHandoff.usernameHint")}>
            <TextInput id={`${row?.id ?? kind}-username`} autoComplete="off" value={draft.username} onChange={(event) => set("username", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField label={t("calibreHandoff.library")} htmlFor={`${row?.id ?? kind}-calibre-library`} hint={calibreChoices ? t("calibreHandoff.libraryHint") : t("calibreHandoff.libraryHintUnsaved")}>
            {calibreChoices ? (
              <SelectInput id={`${row?.id ?? kind}-calibre-library`} value={draft.libraryId} onChange={(event) => set("libraryId", event.target.value)} disabled={effectsDisabled}>
                <option value="">{t("calibreHandoff.defaultLibrary")}</option>
                {draft.libraryId && !calibreChoices.some((library) => library.id === draft.libraryId) && <option value={draft.libraryId}>{draft.libraryId}</option>}
                {calibreChoices.map((library) => <option key={library.id} value={library.id}>{library.default ? t("calibreHandoff.libraryIsDefault", { name: library.name }) : library.name}</option>)}
              </SelectInput>
            ) : (
              <TextInput id={`${row?.id ?? kind}-calibre-library`} value={draft.libraryId} onChange={(event) => set("libraryId", event.target.value)} disabled={effectsDisabled} />
            )}
          </FormField>
          <FormField label={t("calibreHandoff.maxSize")} htmlFor={`${row?.id ?? kind}-calibre-max`} hint={t("calibreHandoff.maxSizeHint", { max: CALIBRE_MAX_MIB })}>
            <TextInput id={`${row?.id ?? kind}-calibre-max`} type="number" min={1} max={CALIBRE_MAX_MIB} step={1} value={draft.maxSizeMiB} onChange={(event) => set("maxSizeMiB", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <div className="grid gap-1 md:col-span-2">
            <Toggle id={`${row?.id ?? kind}-calibre-add`} label={t("calibreHandoff.toggle")} checked={draft.addAfterImport} onChange={(value) => set("addAfterImport", value)} disabled={effectsDisabled} />
            <p className="text-meta text-ink-3">{t("calibreHandoff.toggleHint")}</p>
          </div>
          {mappingMissing && <p className="text-meta text-warning md:col-span-2">{t("calibreHandoff.maxSizeInvalid", { max: CALIBRE_MAX_MIB })}</p>}
        </div>
      )}
      {kind === "booklore" && (
        <div className="grid gap-3 md:grid-cols-2">
          <p className="text-meta text-ink-3 md:col-span-2">{t("readerRefresh.bookloreHelp")}</p>
          <FormField label={t("integrationsPage.mediarrPathOptional")} htmlFor={`${row?.id ?? kind}-mediarr-path`} hint={t("readerRefresh.mappingHint")}>
            <TextInput id={`${row?.id ?? kind}-mediarr-path`} value={draft.mediarrPath} onChange={(event) => set("mediarrPath", event.target.value)} placeholder="/media/books" disabled={effectsDisabled} />
          </FormField>
          <FormField label={t("integrationsPage.pathOptional", { label: descriptor.label })} htmlFor={`${row?.id ?? kind}-external-path`} hint={t("integrationsPage.theSameFolderAsThe")}>
            <TextInput id={`${row?.id ?? kind}-external-path`} value={draft.externalPath} onChange={(event) => set("externalPath", event.target.value)} placeholder="/books" disabled={effectsDisabled} />
          </FormField>
          {mappingMissing && <p className="text-meta text-warning md:col-span-2">{t("integrationsPage.pathPairRequired")}</p>}
        </div>
      )}
      {kind === "slskd" && (
        <div className="grid gap-3 md:grid-cols-2">
          <FormField label={t("integrationsPage.slskdCompletedPath")} htmlFor={`${row?.id ?? kind}-remote`} hint={t("integrationsPage.prefixReportedBySlskdAfter")}>
            <TextInput id={`${row?.id ?? kind}-remote`} value={draft.remotePrefix} onChange={(event) => set("remotePrefix", event.target.value)} placeholder="/downloads" disabled={effectsDisabled} />
          </FormField>
          <FormField label={t("integrationsPage.mediarrVisiblePath")} htmlFor={`${row?.id ?? kind}-local`} hint={t("integrationsPage.theExactSameDirectoryAs")}>
            <TextInput id={`${row?.id ?? kind}-local`} value={draft.localPrefix} onChange={(event) => set("localPrefix", event.target.value)} placeholder="/downloads/slskd" disabled={effectsDisabled} />
          </FormField>
          <Toggle id={`${row?.id ?? kind}-prepared`} label={t("integrationsPage.preparedKey")} checked={draft.preparedKey} onChange={(value) => set("preparedKey", value)} disabled={effectsDisabled} />
        </div>
      )}

      {mediaServer && mappingMissing && <p className="text-meta text-warning">{t("integrationsPage.pathPairRequired")}</p>}
      {canPreview && (
        <div className="grid gap-2">
          <Button className="justify-self-start" type="button" disabled={preview.isPending || save.isPending || !draft.url.trim() || !draft.credential.trim() || mappingMissing} onClick={() => preview.mutate()}>
            {preview.isPending ? t("integrationsPage.testing") : t("integrationsPage.previewMediaServer")}
          </Button>
          {preview.isError && <p role="alert" className="text-meta text-danger">{t("integrationsPage.mediaServerPreviewFailed")}</p>}
          {preview.data && (
            <div className="grid gap-2" role="status">
              <p className="text-meta text-ink-2">{t("integrationsPage.mediaServerPreviewConnected")}</p>
              {preview.data.roots.length === 0 && <p className="text-meta text-ink-3">{t("integrationsPage.mediaServerPreviewNoRoots")}</p>}
              {preview.data.roots.map(({ path, domain, label, state }) => (
                <LedgerRow key={`${domain}:${path}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-ui">
                    <span className="min-w-0 break-all">{label ? `${label} · ${path}` : path}</span>
                    <StateChip tone={state === "covered" ? "success" : "warning"}>{t(`integrationsPage.mediaServerPreview.${state}`)}</StateChip>
                  </div>
                </LedgerRow>
              ))}
            </div>
          )}
        </div>
      )}
      {canPrepare ? <div className="space-y-2 text-meta">
        <p>{t("integrationsPage.plexPreparation")}</p>
        <Button type="button" disabled={prepare.isPending || verifiedPaths.length >= 12 ||
          !hasServerPath || !hasLocalPath ||
          !preview.data?.roots.some(root => root.path === draft.mediarrPath.trim() && root.state === "covered") ||
          verifiedPaths.some(pair => pair.mediarrPath === draft.mediarrPath.trim() || pair.serverPath === draft.externalPath.trim())}
          onClick={() => {
            setVerifiedPaths([...verifiedPaths, { mediarrPath: draft.mediarrPath.trim(), serverPath: draft.externalPath.trim() }]);
            setDraft({ ...draft, mediarrPath: "", externalPath: "" });
            preview.reset();
          }}>{t("integrationsPage.plexIncludePath")}</Button>
        {verifiedPaths.map(pair => <div key={pair.mediarrPath} className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 break-all">{pair.mediarrPath} → {pair.serverPath}</span>
          <Button type="button" variant="ghost" disabled={prepare.isPending}
            onClick={() => setVerifiedPaths(verifiedPaths.filter(item => item !== pair))}>{t("integrationsPage.plexOmitPath")}</Button>
        </div>)}
        <Button type="button" variant="primary"
          disabled={!verifiedPaths.length || prepare.isPending || preview.isPending || hasLocalPath || hasServerPath}
          onClick={() => prepare.mutate()}>{t("integrationsPage.plexPrepare")}</Button>
        {prepare.isError && <p role="alert">{t("integrationsPage.plexPreparationFailed")}</p>}
      </div> : effectsDisabled && <p className="text-meta text-warning">{disabledReason}</p>}
      {prepare.isSuccess && <p role="status">{t("integrationsPage.plexPrepared", { backup: prepare.data.backup })}</p>}
      {save.isError && (
        <p role="alert" className="text-meta text-danger">{save.error.message}</p>
      )}
      <DirtyFormActions dirty={JSON.stringify(draft) !== actionBaseline} revision={JSON.stringify(draft)} busy={save.isPending || prepare.isPending} label={draft.name.trim() || descriptor.label} {...(!editing ? { onCancel: () => { setDraft(draftFor(kind)); setVerifiedPaths([]); prepare.reset(); save.reset(); preview.reset(); } } : {})} className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={effectsDisabled || save.isPending || !draft.name.trim() || !draft.url.trim() || mappingMissing} title={effectsDisabled ? disabledReason : undefined}>
          {save.isPending ? t("integrationsPage.saving") : editing ? t("integrationsPage.save", { label: descriptor.label }) : t("integrationsPage.add", { label: descriptor.label })}
        </Button>
        {editing && (
          <Button type="button" variant="ghost" onClick={onDone}>{t("integrationsPage.cancel")}</Button>
        )}
      </DirtyFormActions>
    </form>
  );
}

function objectLabel(value: unknown, fallback: string): string {
  if (!value || typeof value !== "object") return fallback;
  const record = value as Record<string, unknown>;
  for (const key of ["name", "title", "displayName", "libraryName", "nodeName", "id"]) {
    if (typeof record[key] === "string" && record[key]) return record[key] as string;
  }
  const media = record.media;
  if (media && typeof media === "object") {
    const mediaRecord = media as Record<string, unknown>;
    if (typeof mediaRecord.title === "string") return mediaRecord.title;
    if (typeof mediaRecord.name === "string") return mediaRecord.name;
  }
  return fallback;
}

function DetailPanel({ kind, data }: { kind: IntegrationKind; data: Record<string, unknown> }) {
  if (Array.isArray(data.libraries)) {
    return (
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {data.libraries.map((library, index) => (
          <LedgerRow key={index}><span className="text-ui">{objectLabel(library, t("residual.library_value0_f9b348", { value0: index + 1 }))}</span></LedgerRow>
        ))}
        {data.libraries.length === 0 && (
          <p className="text-meta text-ink-3">{t("integrationsPage.noLibrariesReported")}</p>
        )}
      </div>
    );
  }
  if (Array.isArray(data.nodes)) {
    return (
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {data.nodes.map((node, index) => (
          <LedgerRow key={index}><span className="text-ui">{objectLabel(node, t("residual.node_value0_345d3a", { value0: index + 1 }))}</span></LedgerRow>
        ))}
        {data.nodes.length === 0 && (
          <p className="text-meta text-ink-3">{t("integrationsPage.noTdarrNodesReported")}</p>
        )}
      </div>
    );
  }
  if (Array.isArray(data.notifications)) {
    const outcomes: Record<string, string> = {
      queued: t("integrationsPage.crossSeedOutcome.queued"),
      rejected: t("integrationsPage.crossSeedOutcome.rejected"),
      unauthorized: t("integrationsPage.crossSeedOutcome.unauthorized"),
    };
    return (
      <div className="mt-3">
        {(data.notifications as { at?: unknown; outcome?: unknown; infoHash?: unknown }[]).slice(0, 10).map((item, index) => (
          <LedgerRow key={index}>
            <span className="text-ui">{outcomes[String(item.outcome)] ?? String(item.outcome)}</span>
            <span className="text-meta text-ink-3">
              {typeof item.infoHash === "string" ? `${item.infoHash.slice(0, 12)}…` : ""}
              {typeof item.at === "string" ? ` · ${formatDateTime(item.at)}` : ""}
            </span>
          </LedgerRow>
        ))}
        {data.notifications.length === 0 && (
          <p className="text-meta text-ink-3">{t("integrationsPage.noCrossSeedNotifications")}</p>
        )}
      </div>
    );
  }
  if (Array.isArray(data.recentRequests)) {
    return (
      <div className="mt-3">
        {data.recentRequests.slice(0, 10).map((request, index) => (
          <LedgerRow key={index}><span className="text-ui">{objectLabel(request, t("residual.recent_request_value0_30a931", { value0: index + 1 }))}</span></LedgerRow>
        ))}
        {data.recentRequests.length === 0 && (
          <p className="text-meta text-ink-3">{t("integrationsPage.noRecentSeerrRequests")}</p>
        )}
      </div>
    );
  }
  if (data.capabilities && typeof data.capabilities === "object" && !Array.isArray(data.capabilities)) {
    const caps = data.capabilities as Record<string, unknown>;
    const reachable = caps.reachable === true;
    const supportsSearch = caps.supportsSearch === true;
    const supportsDownloads = caps.supportsDownloads === true;
    return (
      <div className="mt-3 flex flex-wrap gap-2">
        <StateChip tone={reachable ? "success" : "danger"}>{reachable ? t("integrationsPage.reachable") : t("integrationsPage.unreachable")}</StateChip>
        {typeof caps.version === "string" && <StateChip tone="info">v{caps.version}</StateChip>}
        <StateChip tone={supportsSearch ? "success" : "neutral"}>{Boolean(supportsSearch) ? t("integrationsPage.searchYes") : t("integrationsPage.searchNo")}</StateChip>
        <StateChip tone={supportsDownloads ? "success" : "warning"}>{Boolean(supportsDownloads) ? t("integrationsPage.isolatedDownloadsYes") : t("integrationsPage.isolatedDownloadsNo")}</StateChip>
        {typeof caps.detail === "string" && (
          <p className="w-full text-meta text-ink-3">{caps.detail}</p>
        )}
      </div>
    );
  }
  return (
    <p className="mt-3 text-meta text-ink-3">{t("integrationsPage.returnedNoAdditionalDetail", { label: PROVIDERS[kind].label })}</p>
  );
}

function IntegrationCard({ row, effectsDisabled, disabledReason }: { row: IntegrationRow; effectsDisabled: boolean; disabledReason: string;
}) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false), [readerProtected, setReaderProtected] = useState(false), [collectionProtected, setCollectionProtected] = useState(false);
  const reader = row.kind === "komga" || row.kind === "kavita" || row.kind === "navidrome" || row.kind === "lastfm";
  const actionDisabled = effectsDisabled || reader && editing || readerProtected || collectionProtected;
  const revisionMissing = reader && !row.revision;
  const [expanded, setExpanded] = useState(false);
  const detail = useQuery({
    queryKey: ["integration-detail", row.id],
    queryFn: () => api<Record<string, unknown>>(`/integrations/${row.id}/detail`),
    enabled: expanded && PROVIDERS[row.kind].supportsDetail,
    retry: false,
  });
  const test = useMutation({
    mutationFn: () => api<{ ok: boolean; version?: string; detail?: string; status?: IntegrationStatus }>(`/integrations/${row.id}/test`, { method: "POST" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["integrations"] }),
  });
  const toggle = useMutation({
    mutationFn: () => api(`/integrations/${row.id}`, { method: "PUT", body: JSON.stringify({ enabled: !row.enabled, ...(reader ? { expectedRevision: row.revision } : {}) }) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["integrations"] }),
  });
  const remove = useMutation({
    mutationFn: () => api(`/integrations/${row.id}`, { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["integrations"] }),
  });
  const refresh = useMutation({
    mutationFn: () => api(`/integrations/${row.id}/refresh`, { method: "POST", body: JSON.stringify({ paths: [] }) }),
  });
  const health = test.data ?? row.lastHealth;
  const status = test.data?.status ?? row.status;
  const descriptor = PROVIDERS[row.kind];
  const scan = scanLine(row.lastScan, formatDateTime);

  return (
    <Panel title={`${descriptor.label} · ${row.name}`} description={descriptor.description}>
      <div className="flex flex-wrap items-center gap-2">
        <StateChip tone={!row.enabled ? "neutral" : health?.ok ? "success" : health ? "danger" : "neutral"}>
          {!row.enabled ? t("integrationsPage.disabled") : health?.ok ? t("integrationsPage.connected") : status?.state === "auth-failed" ? t("integrationsPage.authFailed") : health ? t("integrationsPage.failing") : t("integrationsPage.untested")}
        </StateChip>
        {health?.version && <StateChip tone="info">v{health.version}</StateChip>}
        <span className="font-mono text-meta text-ink-3">{textSetting(row.settings, "url")}</span>
        {row.lastHealthAt && (
          <span className="text-meta text-ink-3">{t("integrationsPage.checked", { formatDateTime: formatDateTime(row.lastHealthAt) })}</span>
        )}
        <div className="ml-auto flex flex-wrap gap-2">
          <Button onClick={() => test.mutate()} disabled={actionDisabled || test.isPending} title={effectsDisabled ? disabledReason : undefined}>{test.isPending ? t("integrationsPage.testing") : t("integrationsPage.test")}</Button>
          {descriptor.supportsDetail && <Button aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>{expanded ? t("integrationsPage.hideDetails") : t("integrationsPage.details")}</Button>}
          {descriptor.supportsRefreshAll && (
            <Button onClick={() => refresh.mutate()} disabled={actionDisabled || refresh.isPending} title={effectsDisabled ? disabledReason : undefined}>{refresh.isPending ? t("integrationsPage.refreshing") : t("integrationsPage.refreshLibrary")}</Button>
          )}
          <Button aria-expanded={editing} onClick={() => setEditing((value) => !value)} disabled={effectsDisabled || readerProtected || collectionProtected} title={effectsDisabled ? disabledReason : undefined}>{editing ? t("integrationsPage.closeEditor") : t("integrationsPage.edit")}</Button>
          {!reader && <Button onClick={() => toggle.mutate()} disabled={actionDisabled || revisionMissing || toggle.isPending} title={effectsDisabled ? disabledReason : undefined}>{row.enabled ? t("integrationsPage.disable") : t("integrationsPage.enable")}</Button>}
          <Button variant="danger" onClick={async () => { if (
                await confirmDestructive(t("integrationsPage.removeIntegration", { label: descriptor.label, name: row.name }))) remove.mutate(); }} disabled={actionDisabled || remove.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("integrationsPage.remove")}</Button>
        </div>
      </div>
      {row.kind === "plex" && <><PlexLinkButton integrationId={row.id} disabled={effectsDisabled || editing || readerProtected || collectionProtected} disabledReason={disabledReason} /><PlexMusicAccountSettings integrationId={row.id} disabled={editing || collectionProtected} onProtectedChange={setReaderProtected} /></>}
      {row.enabled && (row.kind === "plex" || row.kind === "jellyfin") && <MediaServerCollections integrationId={row.id} onProtectedChange={setCollectionProtected} parentReady={() => {
        const state = qc.getQueryState<{integrations: IntegrationRow[]}>(["integrations"]);
        return !editing && !readerProtected && state?.status === "success" && !state.isInvalidated && state.data?.integrations.some(item => item.id === row.id && item.kind === row.kind && item.enabled) === true;
      }} />}
      {status && <IntegrationStatusLine status={status} />}
      {row.kind === "romm" && row.enabled && <RommHandoffLine integrationId={row.id} handoff={row.lastHandoff} disabled={actionDisabled} disabledReason={disabledReason} />}
      {scan && (
        <p className={`mt-2 text-meta ${scan.tone === "danger" ? "text-danger" : scan.tone === "warning" ? "text-warning" : "text-ink-3"}`}>
          {scan.text}
        </p>
      )}
      {health?.detail && (
        <p className={`mt-2 text-meta ${health.ok ? "text-ink-3" : "text-danger"}`}>{health.detail}</p>
      )}
      {test.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">{test.error.message}</p>
      )}
      {toggle.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">{toggle.error.message}</p>
      )}
      {remove.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">{remove.error.message}</p>
      )}
      {refresh.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">{refresh.error.message}</p>
      )}
      {refresh.isSuccess && (
        <p role="status" className="mt-2 text-meta text-success">{t("integrationsPage.refreshRequestCompleted")}</p>
      )}
      {expanded &&
        (detail.isPending ? (
          <p className="mt-3 text-meta text-ink-3">{t("integrationsPage.loadingProviderDetail")}</p>
        ) : detail.isError ? (
          <p className="mt-3 text-meta text-danger">{t("integrationsPage.detailUnavailable", { message: detail.error.message })}</p>
        ) : detail.data ? (
          <DetailPanel kind={row.kind} data={detail.data} />
        ) : null)}
      {editing && (
        <div className="mt-5 border-t border-rule pt-5"><IntegrationEditor kind={row.kind} row={row} effectsDisabled={effectsDisabled} disabledReason={disabledReason} onDone={() => setEditing(false)} onProtectedChange={setReaderProtected} /></div>
      )}
    </Panel>
  );
}

function IntegrationGroup({
  title,
  description,
  kinds,
  rows,
  effectsDisabled,
  disabledReason,
  preparePlex = false,
}: {
  title: string;
  preparePlex?: boolean;
  description: string;
  kinds: readonly IntegrationKind[];
  rows: IntegrationRow[];
  effectsDisabled: boolean;
  disabledReason: string;
}) {
  const [kind, setKind] = useState<IntegrationKind>(kinds[0]!), [readerProtected, setReaderProtected] = useState(false);
  return (
    <section className="space-y-4">
      <div>
        <SectionLabel as="h2" trailing={String(rows.length)}>{title}</SectionLabel>
        <p className="mt-1 text-ui text-ink-2">{description}</p>
      </div>
      {rows.length === 0 ? (
        <EmptyState title={t("integrationsPage.noConfigured", { toLowerCase: title.toLowerCase() })} description={t("integrationsPage.chooseAProviderBelowTo")} />
      ) : (
        rows.map((row) => (
          <IntegrationCard key={row.id} row={row} effectsDisabled={effectsDisabled} disabledReason={disabledReason} />
        ))
      )}
      <Panel title={t("integrationsPage.add", { label: PROVIDERS[kind].label })} description={PROVIDERS[kind].description}>
        <div className="mb-4 max-w-xs">
          <FormField label={t("integrationsPage.provider")} htmlFor={`${title}-provider`}>
            <SelectInput id={`${title}-provider`} value={kind} onChange={(event) => setKind(event.target.value as IntegrationKind)} disabled={(effectsDisabled && kinds !== MEDIA_SERVER_KINDS) || readerProtected}>
              {kinds.map((candidate) => (
                <option key={candidate} value={candidate}>{PROVIDERS[candidate].label}</option>))}
            </SelectInput>
          </FormField>
        </div>
        <IntegrationEditor key={kind} kind={kind} effectsDisabled={effectsDisabled} disabledReason={disabledReason} preparePlex={preparePlex} onProtectedChange={setReaderProtected} />
      </Panel>
    </section>
  );
}

function SeerrPersonaSetup({ effectsDisabled, disabledReason }: { effectsDisabled: boolean; disabledReason: string;
}) {
  const [issued, setIssued] = useState<{ persona: string; token: string } | null>(null);
  const issue = useMutation({
    mutationFn: (persona: "radarr" | "sonarr") => issueTokenOnce({ name: `seerr-${persona}`, scopes: [`compat:${persona}`] }, (result) => setIssued({ persona, token: result.token })),
  });
  return (
    <Panel title={t("integrationsPage.seerrCompatibilityPersonas")} description={t("integrationsPage.issueScopedRadarrSonarrCompatibility")}>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => issue.mutate("radarr")} disabled={effectsDisabled || issue.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("integrations.seerr.issueRadarr")}</Button>
        <Button onClick={() => issue.mutate("sonarr")} disabled={effectsDisabled || issue.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("integrations.seerr.issueSonarr")}</Button>
      </div>
      {issued && (
        <div className="font-mono mt-3 border-l-4 border-accent bg-accent/10 px-3 py-2 text-meta"><p>{t("integrationsPage.urlBaseCompat", { persona: issued.persona })}</p><p className="break-all">{t("integrationsPage.apiKey2", { token: issued.token })}</p><p className="mt-1 text-ink-3">{t("integrationsPage.shownOnceSaveItIn")}</p><Button className="mt-2" variant="ghost" onClick={() => { setIssued(null); issue.reset(); }}>{t("integrationsPage.iSavedItHideValue")}</Button></div>
      )}
    </Panel>
  );
}

function notificationKindLabel(kind: NotificationKind): string {
  switch (kind) {
    case "smtp": return t("integrationsPage.emailSmtp");
    case "arr-webhook": return t("integrationsPage.arrWebhook");
    case "notifiarr": return "Notifiarr";
    case "apprise": return "Apprise";
    case "pushbullet": return "Pushbullet";
    case "join": return "Join";
    case "signal": return "Signal";
    case "custom-script": return t("integrationsPage.customScript");
    default: return kind;
  }
}

function NotificationTargetCreate({ effectsDisabled, disabledReason }: { effectsDisabled: boolean; disabledReason: string;
}) {
  const qc = useQueryClient();
  const session = useSession();
  const [kind, setKind] = useState<NotificationKind>("webhook");
  const [secure, setSecure] = useState(false);
  const [name, setName] = useState("");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [formGeneration, setFormGeneration] = useState(0);
  const add = useMutation({
    mutationFn: (payload: { kind: NotificationKind; name: string; settings: Record<string, unknown>; events: string[];
    }) => api("/notifications/targets", { method: "POST", body: JSON.stringify(payload) }),
    onSuccess: () => {
      setName("");
      setFieldValues({});
      setKind("webhook");
      setSecure(false);
      setFormGeneration((value) => value + 1);
      for (const queryKey of NOTIFICATION_TARGET_CREATED_KEYS) void qc.invalidateQueries({ queryKey });
    },
  });
  const sensitiveField = (key: string, type?: NotificationField["type"]) =>
    type === "password" || /token|secret|password|authorization|webhookurl/i.test(key);
  const reviewSettings = Object.fromEntries(
    NOTIFICATION_FIELDS[kind].map((field) => [
      field.key,
      field.type === "url"
        ? fieldValues[field.key]
          ? "[URL entered]"
          : ""
        : sensitiveField(field.key, field.type)
          ? fieldValues[field.key]
            ? "[entered]"
            : ""
          : (fieldValues[field.key] ?? ""),
    ])
  );
  const review = useSettingsChangeReview({
    baseline: {
      kind: "webhook",
      name: "",
      settings: { url: "", authorizationHeader: "" },
      secure: false,
    },
    current: { kind, name, settings: reviewSettings, ...(kind === "smtp" ? { secure } : {}) },
    authority: { actor: session.data?.user.id, role: session.data?.user.role },
    revision: [
      session.data?.user.id,
      session.data?.user.role,
      effectsDisabled,
      add.isPending,
      formGeneration,
      kind,
      name,
      JSON.stringify(fieldValues),
      secure,
    ],
    canConfirm: !effectsDisabled && session.data?.user.role === "admin" && !add.isPending,
    submit: () => {
      if (!name.trim()) return;
          const settings: Record<string, unknown> = {};
          for (const field of NOTIFICATION_FIELDS[kind]) {
            const raw = (fieldValues[field.key] ?? field.options?.[0]?.value ?? "").trim();
            if (!raw) continue;
            settings[field.key] = field.type === "number" ? Number(raw) : raw;
          }
          if (kind === "smtp") settings.secure = secure;
      add.mutate({ kind, name: name.trim(), settings, events: ["*"] });
    },
    labels: {
      kind: t("integrationsPage.provider"),
      name: t("integrationsPage.name"),
      secure: t("integrationsPage.useImplicitTlsTypicallyPort"),
      ...Object.fromEntries(NOTIFICATION_FIELDS[kind].map((field) => [field.key, field.label])),
    },
    title: t("settings.changeReview.title"),
    confirmLabel: t("settings.changeReview.confirm"),
    cancelLabel: t("settings.changeReview.cancel"),
    unchangedLabel: t("settings.changeReview.unchanged"),
  });
  return (
    <Panel
      title={t("integrationsPage.addNotificationTarget")}
      description={t("integrationsPage.chooseAProviderAndFill")}
    >
      <form
        key={formGeneration}
        className="grid gap-4"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          if (effectsDisabled) return;
          if (!name.trim() || add.isPending) return;
          review.requestReview();
        }}
      >
        {review.dialog}
        <div className="grid gap-3 md:grid-cols-2">
          <FormField label={t("integrationsPage.provider")} htmlFor="notification-provider">
            <SelectInput id="notification-provider" value={kind} onChange={(event) => {
                setKind(event.target.value as NotificationKind);
                setFieldValues({});
              }} disabled={effectsDisabled}>
              {(Object.keys(NOTIFICATION_FIELDS) as NotificationKind[]).map((candidate) => (
                <option key={candidate} value={candidate}>{notificationKindLabel(candidate)}</option>))}
            </SelectInput>
          </FormField>
          <FormField label={t("integrationsPage.name")} htmlFor="notification-name">
            <TextInput id="notification-name" name="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("integrationsPage.eGPhoneAlerts")} disabled={effectsDisabled} />
          </FormField>
        </div>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {NOTIFICATION_FIELDS[kind].map((field) => (
            <FormField key={field.key} label={field.label} htmlFor={`notification-${field.key}`}>
              {field.options ? (
                <SelectInput id={`notification-${field.key}`} name={field.key}
                  value={fieldValues[field.key] ?? field.options[0]!.value}
                  onChange={(event) => setFieldValues((current) => ({ ...current, [field.key]: event.target.value }))}
                  disabled={effectsDisabled}>
                  {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </SelectInput>
              ) : (
              <TextInput id={`notification-${field.key}`} name={field.key}
                value={fieldValues[field.key] ?? ""}
                onChange={(event) =>
                  setFieldValues((current) => ({ ...current, [field.key]: event.target.value }))
                } type={field.type ?? "text"} placeholder={field.placeholder} required={field.required} autoComplete={field.type === "password" ? "off" : undefined} disabled={effectsDisabled} />
              )}
            </FormField>
          ))}
        </div>
        {kind === "smtp" && (
          <Toggle id="notification-smtp-secure" label={t("integrationsPage.useImplicitTlsTypicallyPort")} checked={secure} onChange={setSecure} disabled={effectsDisabled} />
        )}
        {effectsDisabled && <p className="text-meta text-warning">{disabledReason}</p>}
        {add.isError && (
          <p role="alert" className="text-meta text-danger">{add.error.message}</p>
        )}
        <DirtyFormActions native busy={add.isPending} label={t("integrationsPage.addNotificationTarget")} cancel onCancel={() => { setKind("webhook"); setSecure(false);
            setName("");
            setFieldValues({});
            setFormGeneration((value) => value + 1); }} className="flex flex-wrap gap-2"><Button type="submit" variant="primary" disabled={effectsDisabled || add.isPending} title={effectsDisabled ? disabledReason : undefined}>{add.isPending ? t("integrationsPage.adding") : t("integrationsPage.addNotificationTarget")}</Button></DirtyFormActions>
      </form>
    </Panel>
  );
}

/** FE102: test every connection in one go and say per line what works, what fails and what fixes it. */
function TestAllIntegrations({ rows, disabled, disabledReason }: { rows: IntegrationRow[]; disabled: boolean; disabledReason: string;
}) {
  const qc = useQueryClient();
  const sweep = useMutation({
    mutationFn: async () => {
      const lines: IntegrationSweepLine[] = [];
      for (const row of rows) {
        const named = { ...row, name: `${PROVIDERS[row.kind].label} · ${row.name}` };
        if (!row.enabled) {
          lines.push(sweepLine(named, null, null));
          continue;
        }
        try {
          const result = await api<IntegrationTestResult>(`/integrations/${row.id}/test`, { method: "POST" });
          lines.push(sweepLine(named, result, null));
        } catch (error) {
          lines.push(sweepLine(named, null, (error as Error).message));
        }
      }
      return lines;
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["integrations"] }),
  });
  if (rows.length === 0) return null;
  return (
    <div className="border-t border-rule py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-meta text-ink-3">{t("integrationSweep.hint")}</p>
        <Button onClick={() => sweep.mutate()} disabled={disabled || sweep.isPending}>
          {sweep.isPending ? t("integrationSweep.running") : t("integrationSweep.button")}
        </Button>
      </div>
      {disabled && <p className="mt-2 text-meta text-ink-3">{disabledReason}</p>}
      {sweep.data && (
        <div className="mt-3" role="status">
          <p className="text-ui font-medium">{sweepSummary(sweep.data)}</p>
          <ul className="mt-2 divide-y divide-rule">
            {sweep.data.map((line) => (
              <li key={line.id} className="py-2 text-ui">
                <span className="flex flex-wrap items-center gap-2">
                  <StateChip tone={line.outcome === "ok" ? "success" : line.outcome === "failed" ? "danger" : "neutral"}>
                    {line.outcome === "ok" ? t("integrationSweep.ok") : line.outcome === "failed" ? t("integrationSweep.failed") : t("integrationSweep.skipped")}
                  </StateChip>
                  <span className="font-medium">{line.name}</span>
                </span>
                {line.detail && (
                  <span className="mt-1 block text-meta text-ink-3">{line.detail}</span>
                )}
                {line.step && <span className="mt-1 block text-meta text-ink-2">{line.step}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function LocalPlexSetup() {
  const qc = useQueryClient();
  type Review = { revision: string; origin: string; pathMappings: { mediarrPath: string; serverPath: string }[] };
  const preview = useMutation({
    retry: false,
    mutationFn: () => api<{ review: Review | null }>("/migration/daily-services/plex"),
  });
  const save = useMutation({
    retry: false,
    mutationFn: (revision: string) => api("/migration/daily-services", {
      method: "POST",
      body: JSON.stringify({ kind: "local-plex", expectedRevision: revision, confirm: true }),
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["integrations"] }),
  });
  const review = preview.data?.review;
  return <details className="mb-4 space-y-3 rounded-panel border border-rule p-4 text-ui">
    <summary className="cursor-pointer font-medium">{t("integrationsPage.plexLocal")}</summary>
    <p>{t("integrationsPage.plexLocalHint")}</p>
    <Button type="button" disabled={save.isPending || preview.isPending} onClick={() => {
      save.reset();
      preview.mutate();
    }}>{t("integrationsPage.plexLocalReview")}</Button>
    {preview.isSuccess && !review && <p role="status">{t("integrationsPage.plexLocalMissing")}</p>}
    {review && <div className="space-y-2">
      <p className="font-medium">{review.origin}</p>
      {review.pathMappings.map(pair => <p key={pair.mediarrPath} className="break-all text-meta">
        {pair.mediarrPath} → {pair.serverPath}
      </p>)}
      <Button type="button" variant="primary" disabled={!save.isIdle || preview.isPending}
        onClick={() => save.mutate(review.revision)}>{t("integrationsPage.plexPrepare")}</Button>
    </div>}
    {(preview.isError || save.isError) && <p role="alert">{t("integrationsPage.plexPreparationFailed")}</p>}
  </details>;
}

export function IntegrationsPage() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const integrationsRead = useQuery({
    queryKey: ["integrations"],
    queryFn: () => api<{ integrations: IntegrationRow[] }>("/integrations"),
    enabled: isAdmin,
  });
  const integrations = withReadableQueryData(integrationsRead);
  const targets = useQuery({
    queryKey: ["notification-targets"],
    queryFn: () => api<{ targets: NotificationTarget[] }>("/notifications/targets"),
    enabled: isAdmin,
  });
  const observe = useObserveMode({ enabled: isAdmin });

  const baseEffectsDisabled = !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const baseDisabledReason = !isAdmin
    ? t("integrationsPage.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("integrationsPage.shadowObserveDeniesIntegrationChanges")
      : t("integrationsPage.runtimeEffectStateMustBe");
  const integrationEffectsDisabled = baseEffectsDisabled || integrations.isPending || integrations.isError;
  const integrationDisabledReason = baseEffectsDisabled ? baseDisabledReason : integrations.isError ? t("integrationsPage.integrationConfigurationCouldNotBe") : t("integrationsPage.integrationConfigurationMustFinishLoadin");
  const notificationEffectsDisabled = baseEffectsDisabled || targets.isPending || targets.isError;
  const notificationDisabledReason = baseEffectsDisabled ? baseDisabledReason : targets.isError ? t("integrationsPage.notificationTargetsCouldNotBe") : t("integrationsPage.notificationTargetsMustFinishLoading");
  const rows = integrations.data?.integrations ?? [];
  const groups = useMemo(() => ({
    connections: rows.filter((row) => CONNECTION_KINDS.includes(row.kind as (typeof CONNECTION_KINDS)[number])),
    mediaServers: rows.filter((row) => MEDIA_SERVER_KINDS.includes(row.kind as (typeof MEDIA_SERVER_KINDS)[number])),
    listening: rows.filter(row => row.kind === "lastfm"),
    musicCounts: rows.filter(row => row.kind === "navidrome"),
    readers: rows.filter((row) => READING_SERVER_KINDS.includes(row.kind as (typeof READING_SERVER_KINDS)[number])),
    publishers: rows.filter((row) => PUBLISHER_KINDS.includes(row.kind as (typeof PUBLISHER_KINDS)[number])),
  }), [rows]);

  const tabs: WorkspaceTab[] = [
    {
      id: "connections",
      label: t("ux.integrations.tab.connections"),
      anchors: ["connections-notifications", "seerr", "home-assistant"],
    },
    {
      id: "servers",
      label: t("ux.integrations.tab.servers"),
      anchors: ["media-servers", "listening-servers", "music-count-servers", "reading-servers", "publishers"],
    },
    {
      id: "metadata",
      label: t("ux.integrations.tab.metadata"),
      anchors: ["metadata-providers", "trakt", "igdb"],
    },
    {
      id: "notifications",
      label: t("ux.integrations.tab.notifications"),
      anchors: ["notification-targets", "web-push"],
    },
  ];
  const activeTab = useWorkspaceTab(tabs, "connections");

  if (session.isPending) return (
      <div className="mx-auto max-w-6xl px-5 py-8 text-ui text-ink-3">{t("integrationsPage.checkingAdministratorAccess")}</div>
    );
  if (session.isError || !isAdmin)
    return (
      <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8"><EmptyState title={session.isError ? t("integrationsPage.administratorAccessUnavailable") : t("integrationsPage.administratorAccessRequired")} description={session.isError ? t("integrationsPage.mediarrCouldNotVerifyAccess") : t("integrationsPage.onlyAnAdministratorCanInspect")} action={session.isError ? (
              <Button onClick={() => void session.refetch()}>{t("integrationsPage.retryAccessCheck")}</Button>
            ) : undefined
          }
        />
      </div>
    );

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("integrationsPage.externalServices")}
        title={t("integrationsPage.integrations")}
        subtitle={t("integrationsPage.externalServicesAreConfiguredBy")}
      />

      {observe.data?.observe && (
        <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink-2">{t("integrationsPage.shadowObserveIsActiveTmdb")}</p>
      )}
      <TestAllIntegrations rows={rows} disabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} />
      {integrations.isError && (
        <div className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui"><p role="alert">{t("integrationsPage.integrationConfigurationCouldNotBe2")}</p><Button className="mt-2" onClick={() => void integrations.refetch()}>{t("integrationsPage.retryIntegrations")}</Button></div>
      )}

      <WorkspaceTabBar tabs={tabs} active={activeTab} label={t("integrationsPage.integrations")} />

      <WorkspacePanel id="connections" active={activeTab}>
        <section id="connections-notifications" className="scroll-mt-6 space-y-8 pt-2">
          <IntegrationGroup title={t("integrationsPage.automationAcquisitionConnections")} description={t("integrationsPage.seerrRequestIntakeTdarrPost")} kinds={CONNECTION_KINDS} rows={groups.connections} effectsDisabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} />
          <SeerrPersonaSetup effectsDisabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} />
          <HomeAssistantMqttSettings />
        </section>
      </WorkspacePanel>

      <WorkspacePanel id="servers" active={activeTab}>
        <div className="space-y-8 pt-2">
          <section id="media-servers" className="scroll-mt-6">
            {isAdmin && observe.observing && observe.data?.takeoverMode === "observe" &&
              integrationsRead.isSuccess && !groups.mediaServers.some(row => row.kind === "plex") &&
              <LocalPlexSetup key={session.data?.user.id} />}
            <IntegrationGroup title={t("integrationsPage.mediaServers")} description={t("integrationsPage.connectPlexJellyfinOrEmby")} kinds={MEDIA_SERVER_KINDS} rows={groups.mediaServers} effectsDisabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason}
              preparePlex={isAdmin && observe.observing && observe.data?.takeoverMode === "observe" && integrationsRead.isSuccess && !groups.mediaServers.some(row => row.kind === "plex")} />
            <MediaServerInsights servers={groups.mediaServers} />
          </section>
          <DisclosureSection
            title={t("ux.integrations.otherServers")}
            hint={t("ux.integrations.otherServersHint")}
            defaultOpen={groups.listening.length + groups.musicCounts.length + groups.readers.length + groups.publishers.length > 0}
          >
            <section id="listening-servers" className="scroll-mt-6"><IntegrationGroup title={t("lastFmConfig.group")} description={t("lastFmConfig.groupDescription")} kinds={LISTENING_SERVER_KINDS} rows={groups.listening} effectsDisabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} /></section>
            <section id="music-count-servers" className="scroll-mt-6"><IntegrationGroup title={t("musicCountConfig.group")} description={t("musicCountConfig.groupDescription")} kinds={MUSIC_COUNT_SERVER_KINDS} rows={groups.musicCounts} effectsDisabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} /></section>
            <section id="reading-servers" className="scroll-mt-6"><IntegrationGroup title={t("readerConfig.group")} description={t("readerConfig.groupDescription")} kinds={READING_SERVER_KINDS} rows={groups.readers} effectsDisabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} /></section>
            <section id="publishers" className="scroll-mt-6">
              <IntegrationGroup title={t("integrationsPage.publishers")} description={t("integrationsPage.mapStableMediarrLibraryPaths")} kinds={PUBLISHER_KINDS} rows={groups.publishers} effectsDisabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} />
            </section>
          </DisclosureSection>
        </div>
      </WorkspacePanel>

      <WorkspacePanel id="metadata" active={activeTab}>
        <div className="space-y-8 pt-2">
          <MetadataProvidersPanel />
          <TraktPanel disabled={integrationEffectsDisabled} disabledReason={integrationDisabledReason} />
          <TraktWatchlistPanel />
          <DisclosureSection
            title={t("ux.integrations.nicheTools")}
            hint={t("ux.integrations.nicheToolsHint")}
          >
            <AnimeMappingSettings disabled={integrationEffectsDisabled} />
            <TranscriptionSettings disabled={integrationEffectsDisabled} />
            {/* FE110: search stored podcast transcripts (read-only) */}
            <TranscriptSearch />
            <IgdbCredentialsPanel />
            <LibretroBoxartToggle />
            <IgdbBulkReview />
          </DisclosureSection>
        </div>
      </WorkspacePanel>

      <WorkspacePanel id="notifications" active={activeTab}>
        <div className="space-y-5 pt-2">
          <SectionLabel>{t("integrations.notifications")}</SectionLabel>
          <NotificationCenter targets={targets.data?.targets ?? []} loading={targets.isPending} loadError={targets.isError ? targets.error instanceof Error ? targets.error.message : t("residual.notification_targets_could_not_be_loaded_4a01d4") : null} retryTargets={() => void targets.refetch()} observeActive={observe.data?.observe === true} effectsDisabled={notificationEffectsDisabled} disabledReason={notificationDisabledReason} />
          <NotificationTargetCreate effectsDisabled={notificationEffectsDisabled} disabledReason={notificationDisabledReason} />
          <WebPushSettings effectsDisabled={baseEffectsDisabled} disabledReason={baseDisabledReason} />
        </div>
      </WorkspacePanel>
    </div>
  );
}
