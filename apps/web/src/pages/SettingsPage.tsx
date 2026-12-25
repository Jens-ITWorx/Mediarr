import { blackholeProtocol } from "../lib/blackhole-settings.js";
import { importedCategorySetting } from "../lib/imported-category-setting.js";
import { deviationCounts, onlyChangedSections, type DeviationsResponse } from "../lib/settings-deviations.js";
import { suggestClient } from "../lib/client-address-hint.js";
import { SettingsPanelProtection, SettingsPanelProtectionNotice, useSettingsReadiness, useSettingsPanelState, useSettingsWrite, useSettingsFamilyBusy, useSettingsDeleteConfirmation, useSettingsPanelProtected, isSettingsOk } from "../components/SettingsPanelProtection.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { DirtyFormActions } from "../components/DirtyFormActions.js";
import { hostFieldError, pathFieldError, portFieldError } from "../lib/field-validation.js";
import { useSettingsChangeReview } from "../components/SettingsChangeReview.js";
import { autoFocusWithFinePointer } from "../lib/pointer.js";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { formatDateTime } from "../lib/format.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch, useRouterState } from "@tanstack/react-router";
import { settingsGroupFromHash } from "../lib/settings-navigation.js";
import { UiIcon } from "../components/UiIcon.js";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { ClientPathCheck } from "../components/ClientPathCheck.js";
import { ClientHealthExtras } from "../components/ClientHealthExtras.js";
import { ClientReportedStorage } from "../components/ClientReportedStorage.js";
import type { DownloadFolderSpace, PathBlockedSummary } from "../lib/client-health-extras.js";
import { ClientPathSuggestions } from "../components/ClientPathSuggestions.js";
import { ClientBandwidth } from "../components/ClientBandwidth.js";
import { RemoteStreamThrottle } from "../components/RemoteStreamThrottle.js";
import { useSessionDraft } from "../lib/form-draft.js";
import { DomainCategoryTable } from "../components/DomainCategoryTable.js";
import { DownloadClientCredentials } from "../components/DownloadClientCredentials.js";
import { DisableUnusedDownloadClient } from "../components/DisableUnusedDownloadClient.js";
import { DownloadClientNetworkObservation } from "../components/DownloadClientNetworkObservation.js";
import { clientsByProtocol, priorityToBecomeDefault } from "../lib/client-defaults.js";
import type { SettingsSearch } from "../lib/settings-search.js";
import { clientVersionCompatibility } from "../lib/client-version-compat.js";
import { t as tr, t } from "../i18n/messages.js";
import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  matchesSettingsQuery,
  normalizeSettingsText,
} from "./settings-sections.js";
import {
  Button,
  DisclosureSection,
  EmptyState,
  FormField,
  PageHeader,
  Panel,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
  SecretInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { confirmationWithDependencies } from "../lib/source-dependencies.js";

/**
 * Capabilities are read GENERICALLY (§16): the server ships the canonical key list with its display
 * copy, so this page never enumerates capability names of its own. A capability added to the model
 * shows up here without a UI change, and cannot end up described one way here and another way in the
 * controls that use it.
 */
type ClientCapabilities = Record<string, boolean | string> & { protocol: string };

interface CapabilityDescriptor {
  key: string;
  label: string;
}

interface SupportedKind {
  kind: string;
  protocol: string;
  capabilities: ClientCapabilities;
}

interface DownloadClient {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  priority: number;
  host: string | null;
  port: number | null;
  useSsl: boolean;
  urlBase: string | null;
  username: string | null;
  category: string | null;
  settings: Record<string, unknown>;
  hasPassword: boolean;
  hasApiKey: boolean;
  protocol: string | null;
  capabilities: ClientCapabilities | null;
  /** P0E: evidence from the last test/observation, never assumed from configuration */
  health: {
    state: "healthy" | "degraded" | "failed" | "untested";
    version: string | null;
    lastTestAt: string | null;
    lastOkAt: string | null;
    lastError: string | null;
    jobCount: number | null;
    /** FE072 (optional on older servers): the paid account end the client reports */
    accountExpiresAt?: string | null;
  };
  /** OP054 (optional on older servers): free space per local download folder */
  downloadSpace?: DownloadFolderSpace[];
  reportedStorage?: unknown;
  /** FE078 (optional on older servers): imports blocked on an unmapped folder */
  pathBlockedImports?: PathBlockedSummary;
  /** Safe, server-derived configuration findings shown on the owning client row. */
  findings: { code: string; severity: "warning" | "info"; message: string; related?: string[] }[];
}

interface DownloadClientsResponse {
  supportedKinds: SupportedKind[];
  clients: DownloadClient[];
  capabilityCatalog: CapabilityDescriptor[];
  inContainer?: boolean;
}

interface TestResult {
  ok: boolean;
  version?: string;
  message?: string;
  latencyMs?: number;
  testedAt?: string;
}

interface ClientFormState {
  name: string;
  kind: string;
  enabled: boolean;
  priority: string;
  host: string;
  port: string;
  useSsl: boolean;
  urlBase: string;
  username: string;
  password: string;
  apiKey: string;
  category: string;
  importedCategory: string;
  tags: string;
  createMissingCategories: boolean;
  watchDirectory: string;
  blackholeProtocol: "torrent" | "usenet";
  outputDirectory: string;
  remotePathPrefix: string;
  localPathPrefix: string;
  additionalPathMappings: Array<{ remotePrefix: string; localPrefix: string }>;
}

const QUERY_KEY = ["download-clients"] as const;
const KIND_LABELS: Record<string, string> = {
  qbittorrent: "qBittorrent",
  get transmission() { return tr("settingsPage.transmission"); },
  get deluge() { return tr("settingsPage.deluge"); },
  sabnzbd: "SABnzbd",
  nzbget: "NZBGet",
  get blackhole() { return tr("settingsPage.blackhole"); },
  aria2: "aria2 (BitTorrent)",
  get flood() { return tr("settingsPage.floodRtorrent"); },
  rtorrent: "rTorrent (XML-RPC)",
  realdebrid: "Real-Debrid",
  getcomics: "GetComics",
};
/** Mediarr itself fetches these clients' files into a local folder: no host, port or mapping. */
const LOCAL_FETCH_KINDS = new Set(["realdebrid", "getcomics"]);
const DEFAULT_PORTS: Record<string, number> = {
  qbittorrent: 8080,
  transmission: 9091,
  deluge: 8112,
  sabnzbd: 8080,
  nzbget: 6789,
  aria2: 6800,
  flood: 3000,
  rtorrent: 80,
};
const USER_PASSWORD_KINDS = new Set([
  "qbittorrent",
  "transmission",
  "deluge",
  "nzbget",
  "flood",
  "rtorrent",
]);

function labelForKind(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

function settingText(settings: Record<string, unknown>, key: string): string {
  const value = settings[key];
  return typeof value === "string" && value !== "•••" ? value : "";
}

export function reviewDownloadClient(
  clientId: string,
  clients: Array<{ id: string }>,
  onReview: (id: string) => void
): void {
  if (clients.some((client) => client.id === clientId)) onReview(clientId);
}

export function downloadClientSettingsLocation(search: SettingsSearch) {
  return { to: "/settings" as const, search, hash: "download-clients" };
}

function pathMappings(
  settings: Record<string, unknown>
): Array<{ remotePrefix: string; localPrefix: string }> {
  const value = settings.pathMappings;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is { remotePrefix: string; localPrefix: string } =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).remotePrefix === "string" &&
      typeof (item as Record<string, unknown>).localPrefix === "string"
  );
}

function initialForm(client: DownloadClient | undefined, kinds: SupportedKind[]): ClientFormState {
  const kind = client?.kind ?? kinds[0]?.kind ?? "qbittorrent";
  const firstMapping = client ? pathMappings(client.settings)[0] : undefined;
  return {
    name: client?.name ?? "",
    kind,
    enabled: client?.enabled ?? true,
    priority: String(client?.priority ?? 10),
    host: client?.host ?? (kind === "blackhole" || LOCAL_FETCH_KINDS.has(kind) ? "" : "localhost"),
    port: client?.port != null ? String(client.port) : String(DEFAULT_PORTS[kind] ?? ""),
    useSsl: client?.useSsl ?? false,
    urlBase: client?.urlBase ?? "",
    username: client?.username ?? "",
    password: "",
    apiKey: "",
    category: client?.category ?? "mediarr",
    importedCategory: client ? settingText(client.settings, "importedCategory") : "",
    tags: client ? settingText(client.settings, "tags") : "",
    createMissingCategories: client?.settings.createMissingCategories === true,
    watchDirectory: client ? settingText(client.settings, "watchDir") : "",
    blackholeProtocol: blackholeProtocol(client?.settings),
    outputDirectory: client
      ? settingText(
          client.settings,
          kind === "aria2" || kind === "flood" || kind === "rtorrent" || LOCAL_FETCH_KINDS.has(kind)
            ? "downloadDir"
            : "outputDir"
        )
      : "",
    remotePathPrefix: firstMapping?.remotePrefix ?? "",
    localPathPrefix: firstMapping?.localPrefix ?? "",
    additionalPathMappings: client ? pathMappings(client.settings).slice(1) : [],
  };
}

/** Clients whose adapter can relabel a finished torrent (post-import category). */
const IMPORTED_CATEGORY_KINDS = new Set(["qbittorrent", "deluge", "rtorrent"]);

function nullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function integer(value: string): number | null {
  if (value.trim().length === 0) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : t("settings.error.request");
}

function validate(form: ClientFormState): string | null {
  if (!form.name.trim()) return t("settings.validation.name");
  if (integer(form.priority) == null) return t("settings.validation.priority");
  if (LOCAL_FETCH_KINDS.has(form.kind)) {
    return /^(\/|[A-Za-z]:[\\/])/.test(form.outputDirectory.trim())
      ? null
      : tr("settingsPage.giveTheAbsoluteFolderWhere");
  }
  if (form.kind === "blackhole") {
    if (!form.watchDirectory.trim() || !form.outputDirectory.trim()) {
      return t("settings.validation.blackhole");
    }
    return null;
  }
  const port = integer(form.port);
  if (!form.host.trim()) return t("settings.validation.host");
  if (port == null || port < 1 || port > 65_535) return t("settings.validation.port");
  const hasPrimaryPath = Boolean(form.remotePathPrefix.trim() || form.localPathPrefix.trim());
  if (
    (form.enabled || hasPrimaryPath) &&
    (!form.remotePathPrefix.trim() || !form.localPathPrefix.trim())
  ) {
    return tr("settingsPage.configureBothTheClientPath");
  }
  if (
    form.additionalPathMappings.some(
      (mapping) => !mapping.remotePrefix.trim() || !mapping.localPrefix.trim()
    )
  ) {
    return tr("settingsPage.completeOrRemoveEveryAdditional");
  }
  return null;
}

function endpoint(client: DownloadClient): string {
  if (client.kind === "blackhole") {
    return settingText(client.settings, "watchDir") || t("settings.client.watchUnavailable");
  }
  if (client.kind === "realdebrid") return "api.real-debrid.com";
  if (client.kind === "getcomics") return "getcomics.org";
  const scheme = client.useSsl ? "https" : "http";
  const base = client.urlBase ? `/${client.urlBase.replace(/^\/+|\/+$/g, "")}` : "";
  return `${scheme}://${client.host ?? "unconfigured"}${client.port ? `:${client.port}` : ""}${base}`;
}

function capabilitySummary(
  capabilities: ClientCapabilities | null,
  catalog: CapabilityDescriptor[]
): string {
  if (!capabilities) return t("settings.client.adapterUnavailable");
  const supported = catalog.filter((c) => capabilities[c.key] === true);
  if (supported.length === 0) return t("settings.client.basicStatus");
  // The count is the honest summary; the matrix below is where the detail lives.
  return t("residual.value0_of_value1_capabilities_594f16", { value0: supported.length, value1: catalog.length });
}

/**
 * The capability matrix. Its job is to answer "which client should I use for this?" — the question
 * an operator actually has when a control is missing — so it compares every client side by side
 * rather than describing each in isolation.
 */
function CapabilityMatrix({
  kinds,
  catalog,
}: {
  kinds: SupportedKind[];
  catalog: CapabilityDescriptor[];
}) {
  if (kinds.length === 0 || catalog.length === 0) return null;
  return (
    <section className="mt-8">
      <SectionLabel>{tr("settingsPage.whatEachClientCanDo")}</SectionLabel>
      <p className="mb-3 text-meta text-ink-3">{tr("settingsPage.controlsAreShownOnlyWhere")}</p>
      <div className="space-y-2 sm:hidden">
        {kinds.map((kind) => (
          <article key={kind.kind} className="rounded-panel border border-rule bg-canvas p-3">
            <h4 className="text-ui font-medium">
              {labelForKind(kind.kind)}
              <span className="ml-2 text-label uppercase text-ink-3">
                {kind.protocol}
              </span>
            </h4>
            <ul className="mt-2 grid grid-cols-1 gap-1 text-meta">
              {catalog.map((capability) => {
                const supported = kind.capabilities[capability.key] === true;
                return (
                  <li key={capability.key} className="flex items-center justify-between gap-3">
                    <span className="min-w-0 text-ink-2">{capability.label}</span>
                    <span className={supported ? "text-success" : "text-ink-3"}>
                      {supported ? tr("settingsPage.yes") : "—"}
                    </span>
                  </li>
                );
              })}
            </ul>
          </article>
        ))}
      </div>
      <div className="hidden w-full min-w-0 max-w-full overflow-hidden sm:block">
        <div className="w-full min-w-0 max-w-full overflow-x-auto">
          <table className="w-full min-w-[520px] border-collapse text-ui">
            <caption className="sr-only">{tr("settingsPage.downloadClientCapabilityComparison")}</caption>
            <thead>
              <tr className="border-b border-rule">
                <th scope="col" className="py-2 pr-3 text-left font-medium text-ink-2">{tr("settingsPage.capability")}</th>
                {kinds.map((k) => (
                  <th
                    key={k.kind}
                    scope="col"
                    className="px-2 py-2 text-left font-medium text-ink-2"
                  >
                    {k.kind}
                    <span className="block text-label uppercase tracking-label text-ink-3">
                      {k.protocol}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {catalog.map((cap) => (
                <tr key={cap.key} className="border-b border-rule last:border-b-0">
                  <th scope="row" className="py-1.5 pr-3 text-left font-normal text-ink-2">
                    {cap.label}
                  </th>
                  {kinds.map((k) => {
                    const yes = k.capabilities[cap.key] === true;
                    return (
                      <td key={k.kind} className="px-2 py-1.5">
                        {/* Text, not colour alone — and a real label for a screen reader. */}
                        <span className={yes ? "text-success" : "text-ink-3"}>
                          <span aria-hidden="true">{yes ? tr("settingsPage.yes") : "—"}</span>
                          <span className="sr-only">
                            {k.kind} {" "}
                            {yes ? tr("settingsPage.supports") : tr("settingsPage.doesNotSupport")}{" "} {cap.label}
                          </span>
                        </span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function DownloadClientForm({
  supportedKinds,
  client,
  onDone,
  effectsDisabled,
  disabledReason,
}: {
  supportedKinds: SupportedKind[];
  client?: DownloadClient;
  onDone: () => void;
  effectsDisabled: boolean;
  disabledReason: string;
}) {
  const queryClient = useQueryClient();
  const write = useSettingsWrite(client ? `client:${client.id}` : "client:create");
  const session = useSession();
  const observe = useObserveMode({ enabled: session.data?.user.role === "admin" });
  // MA019: unsaved, non-secret input survives the phone discarding the app
  const [form, setForm, draftRestored] = useSessionDraft(`client-form:${client?.id ?? "new"}`, () => initialForm(client, supportedKinds));
  const [actionBaseline] = useState(() => JSON.stringify(initialForm(client, supportedKinds)));
  const [attempted, setAttempted] = useState(false);
  const isEdit = client !== undefined;
  const error = validate(form);
  const hosted = LOCAL_FETCH_KINDS.has(form.kind);
  const network = form.kind !== "blackhole" && !hosted;
  const usesPassword = USER_PASSWORD_KINDS.has(form.kind);
  const usesApiKey = form.kind === "sabnzbd" || form.kind.startsWith("aria2") || form.kind === "realdebrid";
  const supportsCategories =
    supportedKinds.find((entry) => entry.kind === form.kind)?.capabilities.supportsCategories ??
    false;
  const prefix = `download-client-${client?.id ?? "new"}`;

  const save = useMutation({
    mutationFn: () => {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        kind: form.kind,
        enabled: form.enabled,
        priority: integer(form.priority) ?? 0,
        host: network ? nullable(form.host) : null,
        port: network ? integer(form.port) : null,
        useSsl: network && form.useSsl,
        urlBase: network ? nullable(form.urlBase) : null,
        username: usesPassword ? nullable(form.username) : null,
      };
      if (supportsCategories) payload.category = nullable(form.category);
      if (hosted) {
        payload.settings = { downloadDir: form.outputDirectory.trim() };
      } else if (!network) {
        payload.settings = {
          protocol: blackholeProtocol({ protocol: form.blackholeProtocol }),
          watchDir: form.watchDirectory.trim(),
          outputDir: form.outputDirectory.trim(),
        };
      } else {
        const primary =
          form.remotePathPrefix.trim() && form.localPathPrefix.trim()
            ? [
                {
                  remotePrefix: form.remotePathPrefix.trim(),
                  localPrefix: form.localPathPrefix.trim(),
                },
              ]
            : [];
        payload.settings = {
          ...(form.kind === "qbittorrent"
            ? { tags: form.tags.trim(), createMissingCategories: form.createMissingCategories }
            : {}),
          ...(form.kind === "deluge" || form.kind === "sabnzbd"
            ? { createMissingCategories: form.createMissingCategories }
            : {}),
          ...(form.kind === "aria2" || form.kind === "flood" || form.kind === "rtorrent"
            ? { downloadDir: form.outputDirectory.trim() }
            : {}),
          ...importedCategorySetting({
            supported: Boolean(supportsCategories) && IMPORTED_CATEGORY_KINDS.has(form.kind),
            value: form.importedCategory,
            isEdit,
          }),
          pathMappings: [
            ...primary,
            ...form.additionalPathMappings.map((mapping) => ({
              remotePrefix: mapping.remotePrefix.trim(),
              localPrefix: mapping.localPrefix.trim(),
            })),
          ],
        };
      }
      if (usesPassword && form.password.length > 0) payload.password = form.password;
      if (usesApiKey && form.apiKey.length > 0) payload.apiKey = form.apiKey;
      return write.request(isEdit ? `/download-clients/${client.id}` : "/download-clients", {
        method: isEdit ? "PUT" : "POST",
        body: JSON.stringify(payload),
      }, (value): value is { ok: true } | { id: string } => isEdit ? isSettingsOk(value) : !!value && typeof value === "object" && "id" in value && typeof value.id === "string" && value.id.length > 0);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      onDone();
    },
  });

  const review = useSettingsChangeReview({
    authority: session.data?.user
      ? { actor: session.data.user.id, role: session.data.user.role }
      : undefined,
    baseline: JSON.parse(actionBaseline) as Record<string, unknown>,
    current: form,
    revision: [
      client?.id ?? "create",
      JSON.stringify(client ?? null),
      session.data?.user.id,
      session.data?.user.role,
      observe.data?.observe,
      JSON.stringify(form),
      effectsDisabled,
      write.pending,
      write.uncertain,
      write.readReady,
    ],
    canConfirm:
      !effectsDisabled &&
      session.isSuccess &&
      session.data?.user.role === "admin" &&
      observe.isSuccess &&
      observe.data?.observe === false &&
      !save.isPending &&
      !write.pending &&
      !write.uncertain &&
      write.readReady,
    submit: () => save.mutate(),
    labels: Object.fromEntries(
      Object.entries({
        name: "name",
        kind: "kind",
        enabled: "enabled",
        priority: "priority",
        host: "host",
        port: "port",
        useSsl: "useSsl",
        urlBase: "urlBase",
        username: "username",
        category: "category",
        importedCategory: "importedCategory",
        password: "password",
        apiKey: "apiKey",
        outputDirectory: "outputDirectory",
        watchDirectory: "watchDirectory",
        blackholeProtocol: "blackholeProtocol",
        remotePathPrefix: "remotePathPrefix",
        localPathPrefix: "localPathPrefix",
        additionalPathMappings: "additionalPathMappings",
        tags: "tags",
        createMissingCategories: "createMissingCategories",
      } as const).map(([field, key]) => [field, t(`settings.form.${key}`)])
    ),
    title: t("settings.changeReview.title"),
    confirmLabel: t("settings.changeReview.confirm"),
    cancelLabel: t("settings.changeReview.cancel"),
    unchangedLabel: t("settings.changeReview.unchanged"),
  });

  useSettingsPanelState(client ? `client:${client.id}` : "client:create", { dirty: JSON.stringify(form) !== actionBaseline });
  const patch = (next: Partial<ClientFormState>): void => {
    setForm((current) => ({ ...current, ...next }));
  };
  // ST010: host, port and folders are checked once left, with the text under the field.
  const [leftFields, setLeftFields] = useState<ReadonlySet<string>>(new Set());
  const leave = (key: "host" | "port" | "watchDirectory" | "outputDirectory") => () =>
    setLeftFields((current) => new Set(current).add(key));
  const clientFieldError = (key: "host" | "port" | "watchDirectory" | "outputDirectory"): string | null => {
    if (!leftFields.has(key)) return null;
    if (key === "host") return hostFieldError(form.host);
    if (key === "port") return portFieldError(form.port);
    return pathFieldError(form[key], true);
  };
  const changeKind = (kind: string): void => {
    setForm((current) => ({
      ...current,
      kind,
      host: kind === "blackhole" || LOCAL_FETCH_KINDS.has(kind) ? "" : current.host || "localhost",
      port:
        kind === "blackhole" || LOCAL_FETCH_KINDS.has(kind)
          ? ""
          : String(DEFAULT_PORTS[kind] ?? current.port),
    }));
  };
  // ST056: read a pasted address or a well-known port; nothing is probed on the network
  const suggestion = network
    ? suggestClient(form, supportedKinds.map((entry) => entry.kind), DEFAULT_PORTS)
    : null;
  const applySuggestion = (): void => {
    if (!suggestion) return;
    const kind = !isEdit && suggestion.kinds.length === 1 && suggestion.mismatch ? suggestion.kinds[0]! : form.kind;
    const parsed = suggestion.parsed;
    setForm((current) => ({
      ...current,
      kind,
      ...(parsed
        ? {
            host: parsed.host,
            port: String(parsed.port ?? (parsed.useSsl ? 443 : DEFAULT_PORTS[kind] ?? current.port)),
            useSsl: parsed.useSsl,
            urlBase: parsed.urlBase || current.urlBase,
          }
        : {}),
    }));
  };
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setAttempted(true);
    if (validate(form) || effectsDisabled) return;
    review.requestReview();
  };

  return (
    <form onSubmit={submit} className="space-y-5" noValidate>
      {review.dialog}
      {draftRestored && <p role="status" className="text-meta text-info">{t("formDraft.restored")}</p>}
      <fieldset disabled={save.isPending || write.pending || write.uncertain} className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <FormField deepLink
          label={t("settings.form.name")}
          htmlFor={`${prefix}-name`}
          hint={t("settings.form.nameHint")}
        >
          <TextInput
            id={`${prefix}-name`}
            value={form.name}
            onChange={(event) => patch({ name: event.target.value })}
            placeholder={t("settings.form.namePlaceholder")}
            autoFocus={isEdit && autoFocusWithFinePointer()}
          />
        </FormField>
        <FormField deepLink
          label={t("settings.form.client")}
          htmlFor={`${prefix}-kind`}
          hint={t("settings.form.clientHint")}
        >
          <SelectInput
            id={`${prefix}-kind`}
            value={form.kind}
            disabled={isEdit}
            onChange={(event) => changeKind(event.target.value)}
          >
            {supportedKinds.map((kind) => (
              <option key={kind.kind} value={kind.kind}>
                {labelForKind(kind.kind)}
              </option>
            ))}
          </SelectInput>
        </FormField>
        <FormField deepLink
          label={t("settings.form.priority")}
          htmlFor={`${prefix}-priority`}
          hint={t("settings.form.priorityHint")}
        >
          <TextInput
            id={`${prefix}-priority`}
            type="number"
            value={form.priority}
            onChange={(event) => patch({ priority: event.target.value })}
          />
        </FormField>
        <div className="flex items-end pb-2">
          <Toggle
            id={`${prefix}-enabled`}
            label={t("settings.form.enabled")}
            checked={form.enabled}
            onChange={(enabled) => patch({ enabled })}
          />
        </div>
      </div>

      {network ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <FormField deepLink label={t("settings.form.host")} htmlFor={`${prefix}-host`} error={clientFieldError("host")}>
            <TextInput
              id={`${prefix}-host`}
              onBlur={leave("host")}
              value={form.host}
              onChange={(event) => patch({ host: event.target.value })}
              placeholder="192.168.1.20"
            />
          </FormField>
          <FormField deepLink label={t("settings.form.port")} htmlFor={`${prefix}-port`} error={clientFieldError("port")}>
            <TextInput
              id={`${prefix}-port`}
              onBlur={leave("port")}
              type="number"
              min={1}
              max={65_535}
              value={form.port}
              onChange={(event) => patch({ port: event.target.value })}
            />
          </FormField>
          <FormField deepLink
            label={t("settings.form.urlBase")}
            htmlFor={`${prefix}-base`}
            hint={t("settings.form.urlBaseHint")}
          >
            <TextInput
              id={`${prefix}-base`}
              value={form.urlBase}
              onChange={(event) => patch({ urlBase: event.target.value })}
              placeholder="/downloads"
            />
          </FormField>
          <div className="flex items-end pb-2">
            <Toggle
              id={`${prefix}-ssl`}
              label={t("settings.form.useHttps")}
              checked={form.useSsl}
              onChange={(useSsl) => patch({ useSsl })}
            />
          </div>
          {suggestion && (
            <div role="status" className="flex flex-wrap items-center gap-2 rounded-control border border-rule bg-raised px-3 py-2 text-meta text-ink-2 sm:col-span-2 lg:col-span-4">
              <span>
                {suggestion.kinds.length > 0
                  ? t(suggestion.mismatch ? "st056.looksLikeOther" : "st056.looksLike", {
                      kinds: suggestion.kinds.map(labelForKind).join(t("st056.or")),
                    })
                  : t("st056.addressRead")}{" "}
                {t("st056.noProbe")}
              </span>
              {(suggestion.parsed || (suggestion.mismatch && suggestion.kinds.length === 1 && !isEdit)) && (
                <Button type="button" variant="ghost" onClick={applySuggestion}>
                  {suggestion.parsed ? t("st056.fillIn") : t("st056.switchType", { kind: labelForKind(suggestion.kinds[0]!) })}
                </Button>
              )}
            </div>
          )}
        </div>
      ) : hosted ? (
        <FormField deepLink
          label={tr("settingsPage.localDownloadFolder")}
          htmlFor={`${prefix}-rd-dir`}
          hint={form.kind === "getcomics" ? `${tr("settingsPage.absoluteFolderAsMediarrSees")} ${t("settingsPage.getcomicsClientHint")}` : tr("settingsPage.absoluteFolderAsMediarrSees")}
          error={clientFieldError("outputDirectory")}
        >
          <TextInput
            id={`${prefix}-rd-dir`}
            onBlur={leave("outputDirectory")}
            value={form.outputDirectory}
            onChange={(event) => patch({ outputDirectory: event.target.value })}
            placeholder={form.kind === "getcomics" ? "/data/getcomics" : "/data/debrid"}
          />
        </FormField>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField deepLink label={t("settings.form.blackholeProtocol")} htmlFor={`${prefix}-protocol`} hint={t("settings.form.blackholeProtocolHint")}>
            <SelectInput id={`${prefix}-protocol`} value={form.blackholeProtocol ?? "torrent"} onChange={(event) => patch({ blackholeProtocol: event.target.value === "usenet" ? "usenet" : "torrent" })}>
              <option value="torrent">{t("candidateRow.protocolName.torrent")}</option>
              <option value="usenet">{t("candidateRow.protocolName.usenet")}</option>
            </SelectInput>
          </FormField>
          <FormField deepLink
            label={t("settings.form.watchDir")}
            htmlFor={`${prefix}-watch`}
            hint={t("settings.form.watchDirHint")}
            error={clientFieldError("watchDirectory")}
          >
            <TextInput
              id={`${prefix}-watch`}
              onBlur={leave("watchDirectory")}
              value={form.watchDirectory}
              onChange={(event) => patch({ watchDirectory: event.target.value })}
              placeholder="/data/watch"
            />
          </FormField>
          <FormField deepLink
            label={t("settings.form.outputDir")}
            htmlFor={`${prefix}-output`}
            hint={t("settings.form.outputDirHint")}
            error={clientFieldError("outputDirectory")}
          >
            <TextInput
              id={`${prefix}-output`}
              onBlur={leave("outputDirectory")}
              value={form.outputDirectory}
              onChange={(event) => patch({ outputDirectory: event.target.value })}
              placeholder="/data/completed"
            />
          </FormField>
        </div>
      )}

      {usesPassword ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField deepLink
            label={t("settings.form.username")}
            htmlFor={`${prefix}-username`}
            hint={form.kind === "deluge" ? t("settings.form.delugeUsernameHint") : undefined}
          >
            <TextInput
              id={`${prefix}-username`}
              value={form.username}
              onChange={(event) => patch({ username: event.target.value })}
              autoComplete="off"
            />
          </FormField>
          <FormField deepLink
            label={t("settings.form.password")}
            htmlFor={`${prefix}-password`}
            hint={
              isEdit && client.hasPassword
                ? t("settings.form.passwordStoredHint")
                : form.kind === "deluge"
                  ? t("settings.form.delugePasswordHint")
                  : undefined
            }
          >
            <SecretInput
              id={`${prefix}-password`}
              value={form.password}
              onChange={(event) => patch({ password: event.target.value })}
              autoComplete="new-password"
              placeholder={isEdit && client.hasPassword ? t("settings.form.unchanged") : ""}
            />
          </FormField>
        </div>
      ) : null}

      {usesApiKey ? (
        <FormField deepLink
          label={
            form.kind.startsWith("aria2") ? tr("settingsPage.rpcSecret") : hosted ? tr("settingsPage.apiToken") : t("settings.form.apiKey")
          }
          htmlFor={`${prefix}-api-key`}
          hint={
            isEdit && client.hasApiKey
              ? t("settings.form.apiKeyStoredHint")
              : form.kind.startsWith("aria2")
                ? tr("settingsPage.theRpcSecretConfiguredOn")
                : hosted
                  ? tr("settingsPage.yourPrivateRealDebridApi")
                  : t("settings.form.sabApiKeyHint")
          }
        >
          <SecretInput
            id={`${prefix}-api-key`}
            value={form.apiKey}
            onChange={(event) => patch({ apiKey: event.target.value })}
            autoComplete="off"
            placeholder={isEdit && client.hasApiKey ? t("settings.form.unchanged") : ""}
          />
        </FormField>
      ) : null}

      {network ? (
        <div className="grid gap-4 sm:grid-cols-3">
          {supportsCategories ? (
            <FormField deepLink
              label={t("settings.form.category")}
              htmlFor={`${prefix}-category`}
              hint={
                form.kind === "deluge"
                  ? t("settings.form.delugeCategoryHint")
                  : t("settings.form.categoryHint")
              }
            >
              <TextInput
                id={`${prefix}-category`}
                value={form.category}
                onChange={(event) => patch({ category: event.target.value })}
                placeholder="mediarr"
              />
            </FormField>
          ) : null}
          {supportsCategories && IMPORTED_CATEGORY_KINDS.has(form.kind) ? (
            <FormField deepLink
              label={t("settings.form.importedCategory")}
              htmlFor={`${prefix}-imported-category`}
              hint={t("settings.form.importedCategoryHint")}
            >
              <TextInput
                id={`${prefix}-imported-category`}
                value={form.importedCategory}
                onChange={(event) => patch({ importedCategory: event.target.value })}
                placeholder="imported"
              />
            </FormField>
          ) : null}
          <FormField deepLink
            label={tr("settingsPage.clientCompletedPath")}
            htmlFor={`${prefix}-remote-path`}
            hint={tr("settingsPage.thePathReportedByThis")}
          >
            <TextInput
              id={`${prefix}-remote-path`}
              value={form.remotePathPrefix}
              onChange={(event) => patch({ remotePathPrefix: event.target.value })}
              placeholder="/downloads"
            />
          </FormField>
          <FormField deepLink
            label={tr("settingsPage.mediarrCompletedPath")}
            htmlFor={`${prefix}-local-path`}
            hint={tr("settingsPage.theSameFolderInMediarr")}
          >
            <TextInput
              id={`${prefix}-local-path`}
              value={form.localPathPrefix}
              onChange={(event) => patch({ localPathPrefix: event.target.value })}
              placeholder="/data/downloads"
            />
          </FormField>
        </div>
      ) : null}

      {form.kind === "qbittorrent" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField deepLink
            label={tr("settingsPage.downloadTags")}
            htmlFor={`${prefix}-tags`}
            hint={tr("settingsPage.commaSeparatedTagsMediarrAlso")}
          >
            <TextInput
              id={`${prefix}-tags`}
              value={form.tags}
              onChange={(event) => patch({ tags: event.target.value })}
              placeholder={tr("settingsPage.mediarrAutomation")}
            />
          </FormField>
          <div className="space-y-2 py-2">
            <Toggle
              id={`${prefix}-create-categories`}
              label={tr("settingsPage.createMissingCategoriesWhenAdding")}
              checked={form.createMissingCategories}
              onChange={(createMissingCategories) => patch({ createMissingCategories })}
            />
            <p className="text-meta text-ink-3">{tr("settingsPage.createsOnlyTheRequestedCategory")}</p>
          </div>
        </div>
      ) : null}

      {form.kind === "deluge" || form.kind === "sabnzbd" ? (
        <div className="space-y-2 py-2">
          <Toggle
            id={`${prefix}-create-categories`}
            label={
              form.kind === "deluge"
                ? tr("settingsPage.createMissingLabelsWhenAdding")
                : tr("settingsPage.createMissingCategoriesWhenAdding")
            }
            checked={form.createMissingCategories}
            onChange={(createMissingCategories) => patch({ createMissingCategories })}
          />
          <p className="text-meta text-ink-3">
            {form.kind === "deluge"
              ? tr("settingsPage.needsDelugeSLabelPlugin")
              : tr("settingsPage.createsOnlyTheRequestedCategory2")}
          </p>
        </div>
      ) : null}

      {form.kind === "aria2" || form.kind === "flood" || form.kind === "rtorrent" ? (
        <FormField deepLink
          label={tr("settingsPage.downloadDirectory", { value: form.kind === "flood" ? "Flood" : form.kind === "rtorrent" ? "rTorrent" : "aria2" })}
          htmlFor={`${prefix}-download-dir`}
          hint={
            form.kind === "rtorrent"
              ? tr("settingsPage.optionalAbsoluteDirectoryInRtorrent")
              : form.kind === "flood"
                ? tr("settingsPage.optionalDestinationInTheTorrent")
                : tr("settingsPage.optionalPathInAria2S")
          }
        >
          <TextInput
            id={`${prefix}-download-dir`}
            value={form.outputDirectory}
            onChange={(event) => patch({ outputDirectory: event.target.value })}
            placeholder="/downloads"
          />
        </FormField>
      ) : null}

      {network ? (
        <div className="space-y-3 rounded-panel border border-rule p-3">
          {form.additionalPathMappings.map((mapping, index) => (
            <div key={index} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto]">
              <TextInput
                aria-label={tr("settingsPage.additionalClientPath", { index: index + 1 })}
                value={mapping.remotePrefix}
                onChange={(event) =>
                  patch({
                    additionalPathMappings: form.additionalPathMappings.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, remotePrefix: event.target.value } : item
                    ),
                  })
                }
                placeholder="/another-client-path"
              />
              <TextInput
                aria-label={tr("settingsPage.additionalMediarrPath", { index: index + 1 })}
                value={mapping.localPrefix}
                onChange={(event) =>
                  patch({
                    additionalPathMappings: form.additionalPathMappings.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, localPrefix: event.target.value } : item
                    ),
                  })
                }
                placeholder="/data/another-path"
              />
              <Button
                variant="ghost"
                onClick={() =>
                  patch({
                    additionalPathMappings: form.additionalPathMappings.filter(
                      (_, itemIndex) => itemIndex !== index
                    ),
                  })
                }
              >{tr("settingsPage.removeMapping")}</Button>
            </div>
          ))}
          {form.additionalPathMappings.length < 15 ? (
            <Button
              variant="ghost"
              onClick={() =>
                patch({
                  additionalPathMappings: [
                    ...form.additionalPathMappings,
                    { remotePrefix: "", localPrefix: "" },
                  ],
                })
              }
            >{tr("settingsPage.addAnotherPathMapping")}</Button>
          ) : null}
          {/* ST053: a mapping proposed from running downloads only prefills this form */}
          {client ? (
            <ClientPathSuggestions
              clientId={client.id}
              clientName={client.name}
              primary={{ remotePrefix: form.remotePathPrefix, localPrefix: form.localPathPrefix }}
              additional={form.additionalPathMappings}
              disabled={save.isPending}
              onUse={(next) =>
                patch({
                  remotePathPrefix: next.primary.remotePrefix,
                  localPathPrefix: next.primary.localPrefix,
                  additionalPathMappings: next.additional,
                })
              }
            />
          ) : null}
        </div>
      ) : null}

      {attempted && error ? (
        <p role="alert" className="text-ui text-danger">
          {error}
        </p>
      ) : null}
      {save.isError ? (
        <p role="alert" className="text-ui text-danger">
          {messageFor(save.error)}
        </p>
      ) : null}
<DirtyFormActions dirty={JSON.stringify(form) !== actionBaseline} revision={JSON.stringify(form)} busy={save.isPending || write.pending || write.uncertain} label={form.name.trim() || t("settings.title")} className="flex flex-wrap gap-2">
        <Button
          type="submit"
          variant="primary"
          disabled={effectsDisabled || save.isPending || write.pending || write.uncertain || !write.readReady}
          title={effectsDisabled ? disabledReason : undefined}
        >
          {save.isPending
            ? t("settings.form.saving")
            : isEdit
              ? t("settings.form.save")
              : t("settings.form.add")}
        </Button>
        <Button variant="ghost" onClick={onDone} disabled={save.isPending || write.pending || write.uncertain}>
          {t("settings.form.cancel")}
        </Button>
      </DirtyFormActions>
      </fieldset>
    </form>
  );
}

function ClientRow({
  client,
  supportedKinds,
  catalog,
  editing,
  onEdit,
  testResult,
  onTestResult,
  effectsDisabled,
  disabledReason,
  credentialRepair,
  duplicatePeers,
  onReviewFinding,
}: {
  client: DownloadClient;
  supportedKinds: SupportedKind[];
  catalog: CapabilityDescriptor[];
  editing: boolean;
  onEdit: () => void;
  testResult?: TestResult | undefined;
  onTestResult: (result: TestResult | undefined) => void;
  effectsDisabled: boolean;
  disabledReason: string;
  credentialRepair: boolean;
  duplicatePeers: DownloadClient[];
  onReviewFinding: () => void;
}) {
  const queryClient = useQueryClient();
  const write = useSettingsWrite(`client:${client.id}`), familyBusy = useSettingsFamilyBusy(`client:${client.id}`), familyProtected = useSettingsFamilyBusy(`client:${client.id}`, true), panelProtected = useSettingsPanelProtected();
  const confirmDestructive = useSettingsDeleteConfirmation();
  const [confirming, setConfirming] = useState(false);
  const testProtection = useSettingsPanelState(`client:${client.id}`, {});
  const test = useMutation({
    mutationFn: () => { testProtection({ pending: true }); return api<TestResult>(`/download-clients/${client.id}/test`, { method: "POST" }); },
    onSuccess: onTestResult,
    onError: (error) => onTestResult({ ok: false, message: messageFor(error) }),
    onSettled: () => testProtection({}),
  });
  const preparePaths = useMutation({
    mutationFn: () => api<{ jobsInspected: number; verifiedFolders: number }>(
      `/download-clients/${client.id}/prepare-path-mappings`, { method: "POST" }
    ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });
  const remove = useMutation({
    mutationFn: () => write.request(`/download-clients/${client.id}`, { method: "DELETE" }, isSettingsOk),
    onSuccess: async () => {
      onTestResult(undefined);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });
  useSettingsPanelState(`client:${client.id}`, { pending: confirming });
  const confirmDelete = async (): Promise<void> => {
    if (familyProtected || !write.readReady) return;
    setConfirming(true);
    try { if (await confirmDestructive(await confirmationWithDependencies(t("settings.client.removeConfirm", { name: client.name }), `/download-clients/${encodeURIComponent(client.id)}/dependencies`, "client"))) remove.mutate(); }
    finally { setConfirming(false); }
  };
  const credentialState = [
    client.username ? t("residual.user_value0_41cd29", { value0: client.username }) : null,
    client.hasPassword ? t("settings.client.passwordStored") : null,
    client.hasApiKey ? t("settings.client.apiKeyStored") : null,
  ].filter((value): value is string => value !== null);

  return (
    <li className="border-b border-rule last:border-b-0">
      <div className="flex flex-col gap-4 py-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">{client.name}</h3>
            <StateChip tone={client.enabled ? "success" : "neutral"}>
              {client.enabled ? t("settings.client.enabled") : t("settings.client.disabled")}
            </StateChip>
            <span className="text-label uppercase text-ink-3">
              {labelForKind(client.kind)} · {client.protocol}
            </span>
          </div>
          <p className="mt-1 truncate text-meta text-ink-2">{endpoint(client)}</p>
          {/* ST059: the client's own web interface, in a new tab, at the address configured here */}
          {client.kind !== "blackhole" && !LOCAL_FETCH_KINDS.has(client.kind) && client.host ? (
            <a
              className="mt-1 inline-flex items-center gap-1 text-meta text-accent underline hover:opacity-90"
              href={endpoint(client)}
              target="_blank"
              rel="noreferrer noopener"
            >
              {t("settings.client.openWebUi")}
              <UiIcon name="open_in_new" className="text-meta" />
            </a>
          ) : null}
          <p className="mt-1 text-meta text-ink-3">{tr("settingsPage.priority", { priority: client.priority, capabilitySummary: capabilitySummary(client.capabilities, catalog), value: credentialState.length ? ` · ${credentialState.join(" · ")}` : "" })}
          </p>
          {client.health && client.health.state !== "untested" ? (
            <p className="mt-1 text-meta text-ink-3">
              <StateChip
                tone={
                  client.health.state === "healthy"
                    ? "success"
                    : client.health.state === "degraded"
                      ? "warning"
                      : "danger"
                }
              >
                {client.health.state}
              </StateChip>
              {client.health.version ? ` · ${client.health.version}` : ""}
              {client.health.jobCount != null ? tr("settingsPage.jobsObserved", { jobCount: client.health.jobCount }) : ""}
              {client.health.lastTestAt
                ? tr("settingsPage.lastChecked", { value: formatDateTime(client.health.lastTestAt) })
                : ""}
              {client.health.state !== "healthy" && client.health.lastError
                ? ` · ${client.health.lastError}`
                : ""}
            </p>
          ) : null}
          {client.findings?.length ? (
            <ul className="mt-2 space-y-1" aria-label={t("settings.client.findings")}>
              {client.findings.map((finding) => (
                <DownloadClientFinding
                  key={finding.code}
                  clientName={client.name}
                  finding={finding}
                  onReview={onReviewFinding}
                />
              ))}
            </ul>
          ) : null}
          {testResult ? (
            // VI074: the outcome is a shape and a sentence: tick or cross, response time, the error in one line
            <p
              role="status"
              className={`mt-2 flex items-start gap-1.5 text-meta ${testResult.ok ? "text-success" : "text-danger"}`}
            >
              <UiIcon name={testResult.ok ? "check_circle" : "cancel"} className="text-ui" />
              <span>
                {testResult.ok
                  ? `${t("settings.client.connected")}${testResult.version ? ` · ${testResult.version}` : ""}${testResult.latencyMs != null ? ` · ${testResult.latencyMs} ms` : ""}`
                  : (testResult.message ?? t("settings.client.connectionFailed"))}
              </span>
            </p>
          ) : null}
          {testResult?.ok ? <ClientCompatibilityNote kind={client.kind} version={testResult.version} /> : null}
          {remove.isError ? (
            <p role="alert" className="mt-2 text-meta text-danger">
              {messageFor(remove.error)}
            </p>
          ) : null}
          <ClientReportedStorage clientId={client.id} reportedStorage={client.reportedStorage} />
          <ClientHealthExtras
            clientId={client.id}
            clientName={client.name}
            accountExpiresAt={client.health?.accountExpiresAt}
            downloadSpace={client.downloadSpace}
            pathBlocked={client.pathBlockedImports}
            effectsDisabled={effectsDisabled}
          />
          <ClientPathCheck clientId={client.id} clientName={client.name} />
          <ClientBandwidth clientId={client.id} clientName={client.name} />
          <DownloadClientNetworkObservation key={JSON.stringify([client.kind, client.enabled, client.host, client.port, client.useSsl, client.urlBase, client.username])} clientId={client.id} />
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button
            variant="secondary"
            onClick={() => test.mutate()}
            disabled={effectsDisabled || test.isPending}
            title={effectsDisabled ? disabledReason : undefined}
          >
            {test.isPending && (
              <UiIcon
                name="progress_activity"
                className="animate-spin motion-reduce:animate-none"
              />
            )}
            {test.isPending ? t("settings.client.testing") : t("settings.client.test")}
          </Button>
          <Button variant="ghost" onClick={onEdit} disabled={familyBusy || (panelProtected && !editing)}>
            {editing ? t("settings.client.close") : t("settings.client.edit")}
          </Button>
          <Button
            variant="danger"
            onClick={confirmDelete}
            disabled={effectsDisabled || remove.isPending || familyProtected || !write.readReady}
            title={effectsDisabled ? disabledReason : undefined}
          >
            {remove.isPending ? t("settings.client.removing") : t("settings.client.delete")}
          </Button>
        </div>
      </div>
      {duplicatePeers.length > 0 ? (
        <DisableDuplicateControl client={client} peers={duplicatePeers} />
      ) : null}
      {credentialRepair && client.enabled ? (
        <DisableUnusedDownloadClient
          client={{ id: client.id, name: client.name, kind: client.kind, enabled: client.enabled }}
        />
      ) : null}
      {credentialRepair && client.enabled && client.kind === "deluge" ? (
        <div className="mb-4">
          <Button variant="ghost" onClick={() => preparePaths.mutate()}
            disabled={familyProtected || editing || preparePaths.isPending}>
            {t(preparePaths.isPending ? "settings.client.testing" : "settings.client.prepareIdentityPaths")}
          </Button>
          {preparePaths.data ? <p role="status">{t("settings.client.identityPathsSaved", {
            jobs: preparePaths.data.jobsInspected, folders: preparePaths.data.verifiedFolders,
          })}</p> : null}
          {preparePaths.error ? <p role="alert" className="text-danger">{messageFor(preparePaths.error)}</p> : null}
        </div>
      ) : null}
      {editing ? (
        <div className="mb-4 rounded-panel border border-rule bg-canvas p-4">
          {credentialRepair ? (
            <DownloadClientCredentials client={client} />
          ) : (
            <DownloadClientForm
              supportedKinds={supportedKinds}
              client={client}
              effectsDisabled={effectsDisabled}
              disabledReason={disabledReason}
              onDone={() => {
                onTestResult(undefined);
                onEdit();
              }}
            />
          )}
        </div>
      ) : null}
    </li>
  );
}

export function DownloadClientFinding({
  clientName,
  finding,
  onReview,
}: {
  clientName: string;
  finding: DownloadClient["findings"][number];
  onReview: () => void;
}) {
  return (
    <li
      className={`flex flex-wrap items-baseline gap-x-2 gap-y-1 border-l-2 pl-2 text-meta ${finding.severity === "warning" ? "border-warning text-ink-2" : "border-rule-strong text-ink-3"}`}
    >
      <span className="text-label uppercase tracking-label">
        {finding.severity === "warning"
          ? t("settings.client.finding.warning")
          : t("settings.client.finding.info")}
      </span>
      <span>{finding.message}</span>
      <button
        type="button"
        className="text-accent underline"
        aria-label={t("settings.client.finding.reviewLabel", {
          client: clientName,
          finding: finding.message,
        })}
        onClick={onReview}
      >
        {t("settings.client.finding.review")}
      </button>
    </li>
  );
}

/** Disables only a reviewed duplicate registration; server rechecks endpoint and active ownership. */
function DisableDuplicateControl({
  client,
  peers,
}: {
  client: DownloadClient;
  peers: DownloadClient[];
}) {
  const queryClient = useQueryClient();
  const write = useSettingsWrite(`client:${client.id}`);
  const [keeper, setKeeper] = useState<string | null>(null);
  const chosen = peers.find((peer) => peer.id === keeper);
  const disable = useMutation({
    mutationFn: (keepId: string) =>
      write.request(`/download-clients/${client.id}/disable-duplicate`, {
        method: "POST",
        body: JSON.stringify({ keepId }),
      }, (value): value is { disabled: true; keepId: string } => !!value && typeof value === "object" && "disabled" in value && value.disabled === true && "keepId" in value && value.keepId === keepId),
    onSuccess: async () => {
      setKeeper(null);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });
  useSettingsPanelState(`client:${client.id}`, { dirty: keeper !== null });
  return (
    <div className="mb-4 space-y-2 rounded-panel border border-rule p-3">
      <p className="text-ui text-ink-2">{tr("settingsPage.anotherEnabledDelugeConnectionUses")}</p>
      {peers.map((peer) => (
        <Button
          key={peer.id}
          variant="secondary"
          disabled={disable.isPending || write.pending || write.uncertain || !write.readReady}
          onClick={() => {
            setKeeper(peer.id);
            disable.reset();
          }}
        >{tr("settingsPage.disableThisDuplicateKeep", { name: peer.name, category: peer.category ?? t("residual.no_category_5ac67c") })}</Button>
      ))}
      {chosen ? (
        <div className="space-y-2">
          <p className="text-ui">{tr("settingsPage.disableAndKeepEnabledAt", { name: client.name, category: client.category ?? t("residual.no_category_5ac67c"), name2: chosen.name, category2: chosen.category ?? t("residual.no_category_5ac67c"), host: chosen.host, port: chosen.port })}</p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={disable.isPending || write.pending || write.uncertain || !write.readReady} onClick={() => disable.mutate(chosen.id)}>
              {disable.isPending ? tr("settingsPage.disablingDuplicate") : tr("settingsPage.confirmDisableDuplicate")}
            </Button>
            <Button variant="ghost" disabled={disable.isPending || write.pending || write.uncertain || !write.readReady} onClick={() => setKeeper(null)}>{tr("settingsPage.cancel")}</Button>
          </div>
        </div>
      ) : null}
      {disable.isError ? (
        <p role="alert" className="text-ui text-danger">
          {tr("settingsPage.refreshTheConnectionsAndResolve", { messageFor: messageFor(disable.error) })}</p>
      ) : null}
    </div>
  );
}

function Metric({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="border-t border-rule py-4">
      <p className="text-label uppercase tracking-label text-ink-3">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      <p className="mt-0.5 text-meta text-ink-3">{hint}</p>
    </div>
  );
}

const SETTINGS_WORKSPACE: Record<(typeof SETTINGS_SECTIONS)[number]["to"], string> = {
  get "/settings"() { return tr("settingsPage.settings"); },
  get "/settings/profiles"() { return tr("settingsPage.profiles"); },
  get "/settings/release-restrictions"() { return tr("settingsPage.releaseRestrictions"); },
  get "/subtitles"() { return tr("settingsPage.subtitles"); },
  get "/indexers"() { return tr("settingsPage.indexerObservatory"); },
  get "/studio"() { return tr("settingsPage.studio"); },
  get "/import-lists"() { return tr("settingsPage.importLists"); },
  get "/integrations"() { return tr("settingsPage.integrationCenter"); },
  get "/security"() { return tr("settingsPage.security"); },
  get "/operations"() { return tr("settingsPage.operations"); },
  get "/system"() { return tr("settingsPage.system"); },
};

function SettingsDirectory({
  query,
  onQueryChange,
  downloadClientCount,
  downloadClientsLoading,
  downloadClientsError,
  isAdmin,
  accessPending,
  accessError,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  downloadClientCount: number | null;
  downloadClientsLoading: boolean;
  downloadClientsError: boolean;
  isAdmin: boolean;
  accessPending: boolean;
  accessError: boolean;
}) {
  const hash = useRouterState({ select: (state) => state.location.hash });
  const navigate = useNavigate();
  const selectedGroup = settingsGroupFromHash(hash);
  const groupIcons: Record<string, string> = {
    library: "folder_open",
    acquisition: "download",
    connections: "hub",
    access: "shield",
    system: "settings",
  };
  // ST008: "only changed" — loaded only when switched on, so the directory itself stays one read
  const [onlyChanged, setOnlyChanged] = useState(false);
  const deviations = useQuery({
    queryKey: ["settings", "deviations"],
    enabled: onlyChanged && isAdmin,
    queryFn: () => api<DeviationsResponse>("/settings/deviations"),
  });
  const counts = deviationCounts(onlyChanged ? deviations.data : undefined);
  const filtering = Boolean(query.trim()) || onlyChanged;
  // ST012: on a phone, the directory opens as a list of groups; a group then fills the screen
  const explicitGroup = hash.replace(/^#/, "") !== "";
  const searchedSections = SETTINGS_SECTIONS.filter((section) => matchesSettingsQuery(section, query, t));
  const visible = onlyChanged && deviations.data ? onlyChangedSections(searchedSections, counts, true) : searchedSections;
  const groups = SETTINGS_GROUPS.map((group) => ({
    ...group,
    matches: visible.filter((section) =>
      (group.sections as readonly string[]).includes(section.id)
    ),
  })).filter((group) => group.matches.length > 0);
  return (
    <Panel title={t("settings.sections.title")} description={t("settings.sections.description")}>
      {/* MA124: on a phone the search stays under the app bar while the directory scrolls */}
      <div className="mb-3 flex flex-wrap items-center gap-3 max-sm:sticky max-sm:top-(--app-header-height) max-sm:z-10 max-sm:-mx-3 max-sm:border-b max-sm:border-rule max-sm:bg-raised max-sm:px-3 max-sm:py-2">
        <TextInput
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={t("settings.search.placeholder")}
          aria-label={t("settings.search.label")}
          autoComplete="off"
          maxLength={160}
          aria-controls="settings-directory-results"
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              onQueryChange("");
            }
          }}
          className="max-w-md"
        />
        {query ? (
          <Button variant="ghost" onClick={() => onQueryChange("")}>
            {t("settings.search.clear")}
          </Button>
        ) : null}
        <span className="text-meta text-ink-3" aria-live="polite">
          {query.trim()
            ? t("settings.search.count", { shown: visible.length, total: SETTINGS_SECTIONS.length })
            : ""}
        </span>
        {isAdmin && (
          <Toggle id="settings-only-changed" label={t("st008.onlyChanged")} checked={onlyChanged} onChange={setOnlyChanged} />
        )}
      </div>
      {onlyChanged && (
        <p role="status" className="mb-3 text-meta text-ink-2">
          {deviations.isPending
            ? t("st008.loading")
            : deviations.isError
              ? deviations.error.message
              : t(deviations.data.deviations.length === 0 ? "st008.none" : "st008.summary", {
                  count: deviations.data.deviations.length,
                  covered: deviations.data.covered.length,
                })}
        </p>
      )}
      {/* ST012: phone — the groups as a list with chevrons; a group opens full screen */}
      {!filtering && !explicitGroup && (
        <nav aria-label={tr("settingsPage.settingsCategories")} className="sm:hidden">
          <ul className="divide-y divide-rule rounded-control bg-raised">
            {SETTINGS_GROUPS.map((group) => (
              <li key={group.id}>
                <Link
                  to="/settings"
                  search={{}}
                  hash={`settings-group-${group.id}`}
                  className="flex min-h-14 items-center gap-3 px-3 py-3 focus-visible:outline-2 focus-visible:outline-info"
                >
                  <UiIcon name={groupIcons[group.id] ?? "settings"} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-ui font-medium text-ink">{group.label}</span>
                    <span className="block text-meta text-ink-3">{group.description}</span>
                  </span>
                  <UiIcon name="chevron_right" className="text-ink-3" />
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      )}
      {!filtering && explicitGroup && (
        <div className="mb-3 sm:hidden">
          <Link to="/settings" search={{}} className="inline-flex min-h-11 items-center gap-1 text-ui text-ink-2 focus-visible:outline-2 focus-visible:outline-info">
            <UiIcon name="chevron_left" />
            {t("st012.allGroups")}
          </Link>
        </div>
      )}
      {visible.length === 0 ? (
        <EmptyState
          title={t("settings.search.empty", { q: query.trim() })}
          description={t("settings.search.emptyHint")}
          action={
            <Button variant="secondary" onClick={() => onQueryChange("")}>
              {t("settings.search.clear")}
            </Button>
          }
        />
      ) : null}
      <div
        className="mb-3 flex flex-wrap gap-1 border-b border-rule bg-shell p-1 max-sm:hidden"
        role="group"
        aria-label={tr("settingsPage.settingsCategories")}
      >
        {SETTINGS_GROUPS.map((group) => (
          <button
            key={group.id}
            type="button"
            aria-pressed={!query.trim() && selectedGroup === group.id}
            onClick={() => {
              void navigate({ to: "/settings", search: {}, hash: `settings-group-${group.id}` });
            }}
            className={`flex min-h-11 items-center gap-2 border-b-2 px-3 py-2 text-meta md:min-h-9 ${!query.trim() && selectedGroup === group.id ? "border-accent bg-interactive text-accent" : "border-transparent text-ink-2 hover:bg-interactive"}`}
          >
            <UiIcon name={groupIcons[group.id] ?? "settings"} />
            {group.label}
          </button>
        ))}
      </div>
      <nav
        id="settings-directory-results"
        aria-label={t("settings.tabs.label")}
        className={`grid items-start gap-3 ${!filtering && !explicitGroup ? "max-sm:hidden" : ""}`}
      >
        {groups
          .filter((group) => filtering || group.id === selectedGroup)
          .map((group) => (
            <section
              key={group.id}
              aria-labelledby={`settings-group-${group.id}`}
              className="min-w-0 rounded-control bg-raised p-3 md:p-4"
            >
              <h3
                id={`settings-group-${group.id}`}
                className="text-label font-semibold uppercase tracking-label text-accent"
              >
                {group.label}
              </h3>
              <p className="mb-2 mt-1 text-meta text-ink-2">{group.description}</p>
              {group.matches.map((section) => {
                // A chip only reports something the operator must know; an ordinary row needs none.
                const status: { label: string; tone: StateTone } | null = accessPending
                  ? { label: t("ux.settings.checkingAccess"), tone: "neutral" }
                  : accessError
                    ? { label: t("ux.settings.accessUnknown"), tone: "warning" }
                    : !isAdmin
                      ? { label: t("ux.settings.adminRequired"), tone: "warning" }
                      : section.id !== "download-clients"
                        ? null
                        : downloadClientsLoading
                          ? { label: t("ux.settings.loading"), tone: "info" }
                          : downloadClientsError
                            ? { label: t("ux.settings.unavailable"), tone: "danger" }
                            : downloadClientCount === null
                              ? { label: t("settingsPanels.notLoaded"), tone: "neutral" }
                              : { label: t("residual.value0_configured_c61afe", { value0: downloadClientCount }), tone: "info" };
                return (
                  <div key={section.id} className="border-t border-rule">
                    <Link
                      to={section.to}
                      {...(section.to === "/settings"
                        ? { search: query.trim() ? { q: query } : {} }
                        : { search: query.trim() ? { settingsQuery: query } : {} })}
                      {...(section.hash ? { hash: section.hash } : {})}
                      className="group block min-w-0 px-2 py-3 transition-colors hover:bg-interactive focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info sm:grid sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-x-6"
                    >
                      <span className="min-w-0">
                        <span className="flex items-center gap-3 text-ui font-medium">
                          <SettingsMatch text={t(section.labelKey)} query={query} />
                        </span>
                        <span className="mt-1 block text-meta leading-relaxed text-ink-3">
                          <SettingsMatch text={t(section.descriptionKey)} query={query} />
                        </span>
                        {normalizeSettingsText(query) &&
                        !normalizeSettingsText(
                          `${t(section.labelKey)} ${t(section.descriptionKey)}`
                        ).includes(normalizeSettingsText(query)) ? (
                          <span className="mt-1 block text-meta text-ink-2">{tr("settingsPage.related", { slice: section.keywords
                              .filter((keyword) =>
                                normalizeSettingsText(query)
                                  .split(" ")
                                  .some((term) => normalizeSettingsText(keyword).includes(term))
                              )
                              .slice(0, 3)
                              .join(" · ") || section.id.replaceAll("-", " ") })}
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-2 flex flex-wrap items-center justify-between gap-2 sm:mt-0 sm:flex-col sm:items-end sm:justify-center">
                        {status && <StateChip tone={status.tone}>{status.label}</StateChip>}
                        {(counts.get(section.id) ?? 0) > 0 && (
                          <StateChip tone="info">{t("st008.changedCount", { count: counts.get(section.id) ?? 0 })}</StateChip>
                        )}
                        {/* AU-I02: the arrow belongs to the destination it points at */}
                        <span className="text-meta text-ink-3 group-hover:text-ink">{tr("settingsPage.manageIn", { value: SETTINGS_WORKSPACE[section.to] })}
                          <span aria-hidden="true" className="ml-1.5">→</span>
                        </span>
                      </span>
                    </Link>
                    {section.guidance && (
                      <details className="px-2 pb-3 text-meta text-ink-3">
                        <summary className="cursor-pointer focus-visible:outline-2 focus-visible:outline-info">{tr("settingsPage.scopeAndLimitations")}</summary>
                        <p className="mt-2 max-w-3xl leading-relaxed text-ink-2">
                          {section.guidance}
                        </p>
                      </details>
                    )}
                  </div>
                );
              })}
            </section>
          ))}
      </nav>
    </Panel>
  );
}

function SettingsMatch({ text, query }: { text: string; query: string }) {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!terms.length) return <>{text}</>;
  const matcher = new RegExp(`(${terms.join("|")})`, "gi");
  return (
    <>
      {text.split(matcher).map((part, index) =>
        index % 2 ? (
          <mark key={index} className="bg-accent-muted text-ink">
            {part}
          </mark>
        ) : (
          part
        )
      )}
    </>
  );
}

export function SettingsPage() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  return (
    <SettingsPanelProtection key={JSON.stringify([...(scope ?? [null, null]), session.isSuccess ? session.data?.user.role : null])}><SelectedSettingsPage /></SettingsPanelProtection>
  );
}
function SelectedSettingsPage() {
  const panelProtected = useSettingsPanelProtected();
  const settingsHash = useRouterState({ select: (state) => state.location.hash });
  const navigate = useNavigate();
  const search = useSearch({ from: "/settings" }) as SettingsSearch;
  const session = useSession();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const isAdmin = session.isSuccess && session.data?.user.role === "admin";
  const read = useSettingsClientRead(), qc = useQueryClient();
  const acquisitionActive = settingsGroupFromHash(settingsHash) === "acquisition";
  const activeRef = useRef(acquisitionActive); activeRef.current = acquisitionActive;
  const clientsKey = [...QUERY_KEY, ...(read.scope ?? [null, null]), read.role ?? null] as const;
  const clientsQuery = useQuery({
    queryKey: clientsKey,
    queryFn: async ({ signal }) => {
      if (!activeRef.current) throw new Error(t("settingsPanels.readRequired"));
      const result = await read.read<DownloadClientsResponse>("/download-clients", signal);
      if (!activeRef.current || !result || !Array.isArray(result.clients) || !Array.isArray(result.supportedKinds) || !Array.isArray(result.capabilityCatalog)) throw new Error(t("settingsPanels.readRequired"));
      return result;
    },
    enabled: read.allowed && acquisitionActive, retry: false,
  });
  useEffect(() => { if (!acquisitionActive) void qc.cancelQueries({ queryKey: clientsKey, exact: true }); }, [acquisitionActive, qc, JSON.stringify(clientsKey)]);
  const observe = useObserveMode({ enabled: isAdmin });
  const clients = clientsQuery.data?.clients ?? [];
  const supportedKinds = clientsQuery.data?.supportedKinds ?? [];
  const catalog = clientsQuery.data?.capabilityCatalog ?? [];
  const sorted = useMemo(
    () =>
      [...clients].sort(
        (left, right) => right.priority - left.priority || left.name.localeCompare(right.name)
      ),
    [clients]
  );
  const healthy = clients.filter((client) => testResults[client.id]?.ok).length;
  const tested = clients.filter((client) => testResults[client.id] !== undefined).length;
  const clientDataReady = isAdmin && clientsQuery.isSuccess;
  const clientDataPresent = isAdmin && clientsQuery.data !== undefined;
  useSettingsReadiness(clientDataReady && acquisitionActive && !clientsQuery.isFetching);
  const unavailableHint = session.isPending
    ? tr("settingsPage.checkingAdministratorAccess")
    : session.isError
      ? tr("settingsPage.administratorAccessCouldNotBe")
      : !isAdmin
        ? tr("settingsPage.administratorAccessIsRequired")
        : clientsQuery.isPending
          ? t("settings.downloadClients.loading")
          : clientsQuery.isError
            ? messageFor(clientsQuery.error)
            : null;
  const effectsDisabled =
    !isAdmin || !clientDataReady || observe.isPending || observe.isError || observe.data?.observe === true;
  const mutationDisabledReason = !isAdmin
    ? tr("settingsPage.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("ux.observe.mutationsDenied")
      : tr("settingsPage.runtimeEffectStateMustBe");
  const addDisabled = !clientDataReady || supportedKinds.length === 0 || effectsDisabled || panelProtected;
  const addDisabledReason =
    unavailableHint ??
    (effectsDisabled
      ? mutationDisabledReason
      : supportedKinds.length === 0
        ? tr("settingsPage.noDownloadClientAdaptersAre")
        : undefined);
  const settingsQuery = search.q ?? "";
  const setSettingsQuery = (query: string): void => {
    void navigate({
      to: "/settings",
      search: query.trim() ? { q: query } : {},
      replace: true,
    });
  };
  const navigateToDownloadClients = (): void => {
    void navigate(downloadClientSettingsLocation(search));
  };

  const setResult = (id: string, result: TestResult | undefined): void => {
    setTestResults((current) => {
      if (result) return { ...current, [id]: result };
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  return (
    <div className="mx-auto min-w-0 max-w-[1600px] px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("settings.eyebrow")}
        title={t("settings.title")}
        subtitle={t("settings.subtitle")}
        actions={
          settingsGroupFromHash(settingsHash) === "acquisition" ? (
            <Button
              variant="primary"
              onClick={() => {
                setAdding(true);
                setEditingId(null);
                navigateToDownloadClients();
              }}
              disabled={addDisabled}
              title={addDisabled ? addDisabledReason : undefined}
            >
              {t("settings.downloadClients.add")}
            </Button>
          ) : undefined
        }
      />

      <div className="mt-3">
        <SettingsDirectory
          query={settingsQuery}
          onQueryChange={setSettingsQuery}
          downloadClientCount={clientDataReady ? clients.length : null}
          downloadClientsLoading={clientsQuery.isFetching}
          downloadClientsError={clientsQuery.isError}
          isAdmin={isAdmin}
          accessPending={session.isPending}
          accessError={session.isError}
        />
      </div>

      {observe.data?.observe ? (
        <p className="mt-6 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">{tr("settingsPage.observeIsActiveChooseEdit")}</p>
      ) : null}

      <SettingsPanelProtectionNotice />
      {acquisitionActive && (
        <section
        id="download-clients"
        className="mt-6 min-w-0 max-w-full scroll-mt-6 space-y-6"
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <Metric
            label={t("settings.downloadClients.configured")}
            value={clientDataReady ? String(clients.length) : "—"}
            hint={unavailableHint ?? t("settings.downloadClients.configuredHint")}
          />
          <Metric
            label={t("settings.downloadClients.enabled")}
            value={
              clientDataReady ? String(clients.filter((client) => client.enabled).length) : "—"
            }
            hint={unavailableHint ?? t("settings.downloadClients.enabledHint")}
          />
          <Metric
            label={t("settings.downloadClients.reachable")}
            value={clientDataReady && tested ? `${healthy}/${tested}` : "—"}
            hint={
              unavailableHint ??
              (tested
                ? t("settings.downloadClients.testedHint")
                : t("settings.downloadClients.testHint"))
            }
          />
        </div>

        {clientDataPresent && adding ? (
          <Panel
            title={t("settings.downloadClients.add")}
            description={t("settings.downloadClients.form.description")}
          >
            <DownloadClientForm
              supportedKinds={supportedKinds}
              effectsDisabled={effectsDisabled}
              disabledReason={mutationDisabledReason}
              onDone={() => setAdding(false)}
            />
          </Panel>
        ) : null}

        {clientDataPresent && (
          <DefaultClientChoice
            clients={clients}
            disabled={effectsDisabled}
            disabledReason={mutationDisabledReason}
          />
        )}

        <Panel
          title={t("settings.tabs.downloadClients")}
          description={t("settings.downloadClients.list.description")}
        >
          {session.isPending ? (
            <p className="py-6 text-ui text-ink-3">{tr("settingsPage.checkingAdministratorAccess")}</p>
          ) : null}
          {session.isError ? (
            <div className="py-5">
              <p role="alert" className="text-ui text-danger">{tr("settingsPage.administratorAccessCouldNotBe")}</p>
              <div className="mt-3">
                <Button onClick={() => void session.refetch()}>{tr("settingsPage.retryAccessCheck")}</Button>
              </div>
            </div>
          ) : null}
          {!session.isPending && !session.isError && !isAdmin ? (
            <EmptyState
              title={tr("settingsPage.administratorAccessRequired")}
              description={tr("settingsPage.onlyAnAdministratorCanInspect")}
            />
          ) : null}
          {isAdmin && clientsQuery.isPending ? (
            <p className="py-6 text-ui text-ink-3">{t("settings.downloadClients.loading")}</p>
          ) : null}
          {isAdmin && clientsQuery.isError ? (
            <div className="py-5">
              <p role="alert" className="text-ui text-danger">
                {messageFor(clientsQuery.error)}
              </p>
              <div className="mt-3">
                <Button onClick={() => void clientsQuery.refetch()}>
                  {t("settings.downloadClients.retry")}
                </Button>
              </div>
            </div>
          ) : null}
          {clientDataReady && sorted.length === 0 ? (
            <EmptyState
              title={t("settings.downloadClients.empty")}
              description={t("settings.downloadClients.emptyHint")}
              action={
                <Button
                  variant="primary"
                  onClick={() => {
                    setAdding(true);
                    navigateToDownloadClients();
                  }}
                  disabled={addDisabled}
                  title={addDisabled ? addDisabledReason : undefined}
                >
                  {t("settings.form.add")}
                </Button>
              }
            />
          ) : null}
          {clientDataPresent && sorted.length > 0 ? (
            <ul>
              {sorted.map((client) => (
                <ClientRow
                  key={client.id}
                  client={client}
                  duplicatePeers={
                    isAdmin &&
                    observe.data?.observe === true &&
                    client.enabled &&
                    client.kind === "deluge"
                      ? sorted.filter(
                          (peer) =>
                            peer.id !== client.id &&
                            peer.enabled &&
                            peer.kind === "deluge" &&
                            (peer.host ?? "").trim().toLowerCase() ===
                              (client.host ?? "").trim().toLowerCase() &&
                            peer.port === client.port &&
                            peer.useSsl === client.useSsl &&
                            (peer.urlBase ?? "").trim() === (client.urlBase ?? "").trim()
                        )
                      : []
                  }
                  supportedKinds={supportedKinds}
                  catalog={catalog}
                  editing={editingId === client.id}
                  onEdit={() => {
                    setEditingId((current) => (current === client.id ? null : client.id));
                    setAdding(false);
                  }}
                  testResult={testResults[client.id]}
                  onTestResult={(result) => setResult(client.id, result)}
                  effectsDisabled={effectsDisabled}
                  disabledReason={mutationDisabledReason}
                  credentialRepair={isAdmin && observe.data?.observe === true}
                  onReviewFinding={() => {
                    if (panelProtected) return;
                    reviewDownloadClient(client.id, clients, (id) => {
                      setEditingId(id);
                      setAdding(false);
                      navigateToDownloadClients();
                    });
                  }}
                />
              ))}
            </ul>
          ) : null}
        </Panel>
        {clientDataReady ? (
          <DisclosureSection
            title={t("ux.settings.clientAdvanced")}
            hint={t("ux.settings.clientAdvancedHint")}
          >
            <RemoteStreamThrottle effectsDisabled={effectsDisabled} />
            <DomainCategoryTable
              allowGeneralEdit={observe.mutationsAllowed}
              observeDelugeIds={new Set(
                observe.observing && observe.data?.takeoverMode === "observe"
                  ? sorted.filter((client) => client.kind === "deluge" && client.enabled).map((client) => client.id)
                  : []
              )}
            />
            <CapabilityMatrix kinds={supportedKinds} catalog={catalog} />
          </DisclosureSection>
        ) : null}
      </section>
      )}
    </div>
  );
}

/**
 * ST054: where a grab goes, per protocol, as one choice. Picking another client raises only its
 * priority just above the others of that protocol, which is exactly what the router follows.
 */
function DefaultClientChoice({
  clients,
  disabled,
  disabledReason,
}: {
  clients: DownloadClient[];
  disabled: boolean;
  disabledReason: string | undefined;
}) {
  const queryClient = useQueryClient();
  const groups = clientsByProtocol(clients), write = useSettingsWrite("client:defaults");
  const choose = useMutation({
    mutationFn: ({ id, priority }: { id: string; priority: number }) =>
      write.request(`/download-clients/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ priority }) }, isSettingsOk),
    onSettled: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });
  if (groups.length === 0) return null;
  return (
    <section aria-labelledby="default-clients-heading" className="border-t border-rule py-4">
      <h3 id="default-clients-heading" className="text-ui font-semibold text-ink">{tr("settingsPage.defaultClients")}</h3>
      <p className="mt-1 text-meta text-ink-3">{disabled ? disabledReason : tr("settingsPage.defaultClientsHint")}</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {groups.map((group) => (
          <FormField deepLink key={group.protocol} label={tr("settingsPage.defaultClientFor", { protocol: group.protocol })} htmlFor={`default-client-${group.protocol}`}>
            <SelectInput
              id={`default-client-${group.protocol}`}
              value={group.current.id}
              disabled={disabled || choose.isPending || write.pending || write.uncertain || !write.readReady || group.clients.length < 2}
              onChange={(event) => {
                const priority = priorityToBecomeDefault(clients, event.target.value);
                if (priority !== null) choose.mutate({ id: event.target.value, priority });
              }}
            >
              {group.clients.map((client) => (
                <option key={client.id} value={client.id}>
                  {client.name}
                </option>
              ))}
            </SelectInput>
          </FormField>
        ))}
      </div>
      {choose.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {messageFor(choose.error)}
        </p>
      )}
    </section>
  );
}

/** ST058: whether the version the test reported is one the adapter speaks; unknown stays neutral. */
function ClientCompatibilityNote({ kind, version }: { kind: string; version?: string | null | undefined }) {
  const compat = clientVersionCompatibility(kind, version);
  return (
    <p className={`mt-1 text-meta ${compat.state === "unsupported" ? "text-danger" : "text-ink-3"}`}>
      {compat.state === "supported"
        ? t("settings.client.compatSupported", { minimum: compat.minimum })
        : compat.state === "unsupported"
          ? t("settings.client.compatUnsupported", { minimum: compat.minimum })
          : t("settings.client.compatUnknown")}
    </p>
  );
}
