import { IndexerFavicon } from "../components/IndexerFavicon.js";
import { IndexerWebsiteSettings } from "../components/IndexerWebsiteSettings.js";
import { Tooltip } from "../components/ui/Tooltip.js";
import { DirtyFormActions } from "../components/DirtyFormActions.js";
import { useSettingsChangeReview } from "../components/SettingsChangeReview.js";
import { IndexerDefinitionsPanel } from "../components/IndexerDefinitionsPanel.js";
import { IndexerCatalogPicker } from "../components/IndexerCatalogPicker.js";
import { IndexerDefinitionSettings } from "../components/IndexerDefinitionSettings.js";
import type { IndexerCatalogEntry, IndexerPreset } from "../lib/indexer-catalog.js";
import { IndexerBudgetUsage } from "../components/IndexerBudgetUsage.js";
import { IndexerValuePanel } from "../components/IndexerValuePanel.js";
import { DownloadScorecardPanel } from "../components/DownloadScorecardPanel.js";
import { ProwlarrDependencyPanel } from "../components/ProwlarrDependency.js";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { IndexerPauseNote } from "../components/IndexerPauseNote.js";
import type { IndexerPause } from "../lib/indexer-pause.js";
import { t } from "../i18n/messages.js";
import { UiIcon } from "../components/UiIcon.js";
import { indexerCoverage } from "../lib/indexer-coverage.js";
import {
  INDEXER_DOMAINS,
  disabledDomainsOf,
  domainsSwitchedOffEverywhere,
  withDomainSwitched,
  type IndexerDomain,
} from "../lib/indexer-domains.js";
import { classifyIndexerFailure } from "../lib/indexer-test-failure.js";
import { DISABLE_CHOICES, isPrivateTracker, movePriority, priorityOrder, seedRule } from "../lib/indexer-admin.js";
import { formatBytes } from "../lib/format.js";
import { integerFieldError, numberFieldError, urlFieldError } from "../lib/field-validation.js";
import { indexerSilence, indexerSilenceText } from "../lib/indexer-silence.js";
import {
  Button,
  FormField,
  LedgerRow,
  PageHeader,
  Panel,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
  ActionMenu,
  SecretInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { confirmAction, confirmDestructive } from "../components/ConfirmHost.js";
import { confirmationWithDependencies } from "../lib/source-dependencies.js";

type IndexerState =
  | "untested"
  | "healthy"
  | "degraded"
  | "rate_limited"
  | "failed"
  | "disabled"
  | "disabled_temporarily";
type IndexerProtocol = "torznab" | "newznab" | "rss" | "definition" | "getcomics";
type ReleaseProtocol = "torrent" | "usenet" | "direct" | "unknown";

const STATES: readonly IndexerState[] = ["untested", "healthy", "degraded", "rate_limited", "failed", "disabled"];

interface IndexerRow {
  id: string;
  name: string;
  protocol: IndexerProtocol;
  releaseProtocol: ReleaseProtocol;
  url: string;
  enabled: boolean;
  priority: number;
  hasApiKey: boolean;
  categories: number[];
  /** ST045: media domains this indexer is switched off for; absent (older server) = on everywhere. */
  disabledDomains?: IndexerDomain[];
  definitionId: string | null;
  requestDelayMs: number | null;
  requestTimeoutMs?: number | null;
  rateLimitPerHour: number | null;
  queryLimitPerDay: number | null;
  grabLimitPerDay: number | null;
  minimumSeeders: number | null;
  seedRatio: number | null;
  seedTimeMinutes: number | null;
  /** per-indexer proxy; FlareSolverr requires an explicit risk acknowledgement (TODO 176) */
  proxy?: { kind: "none" } | { kind: "flaresolverr"; url?: string; acknowledgeRisk?: boolean };
  state: IndexerState;
  evidenceAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  disabledUntil: string | null;
  /** ST051: when a temporarily disabled indexer switches itself on again (optional on older servers) */
  reenableAt?: string | null;
  /** ST052: tracker type a declarative definition declares; null/absent = not known */
  privacy?: string | null;
  /** FE071 (optional on older servers) */
  pause?: IndexerPause | null;
  searches24h: number;
  failures24h: number;
  /** grabs from this indexer in the window and how many of them imported */
  contribution?: { windowDays: number; grabs: number; imported: number; failed: number; lastImportedAt: string | null;
  };
}
interface Health {
  state: IndexerState;
  evidenceAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  searches24h: number;
  failures24h: number;
  medianLatencyMs: number | null;
  p95LatencyMs: number | null;
  lastError: string | null;
  disabledUntil: string | null;
}

const HEALTH_TONE: Record<IndexerState, StateTone> = {
  untested: "neutral",
  healthy: "success",
  degraded: "warning",
  rate_limited: "warning",
  failed: "danger",
  disabled: "neutral",
  disabled_temporarily: "danger",
};
const stateLabel = (state: IndexerState): string => t(`indexers.state.${state}`);

interface IndexerDraft {
  name: string;
  protocol: IndexerProtocol;
  releaseProtocol: ReleaseProtocol;
  url: string;
  apiKey: string;
  enabled: boolean;
  priority: string;
  categories: string;
  definitionId: string;
  /** changed settings of the chosen definition; a stored value that is not listed here stays */
  definitionSettings: Record<string, string>;
  /** the same for passwords and keys: an empty one keeps what is stored */
  definitionSecrets: Record<string, string>;
  /** take the account an administrator prepared on the server */
  preparedAccount: boolean;
  requestDelayMs: string;
  requestTimeoutMs: string;
  rateLimitPerHour: string;
  queryLimitPerDay: string;
  grabLimitPerDay: string;
  minimumSeeders: string;
  seedRatio: string;
  seedTimeMinutes: string;
  clearApiKey: boolean;
  proxyKind: "none" | "flaresolverr";
  proxyUrl: string;
  acknowledgeRisk: boolean;
}

function draftFor(row?: IndexerRow): IndexerDraft {
  return {
    name: row?.name ?? "",
    protocol: row?.protocol ?? "torznab",
    releaseProtocol: row?.releaseProtocol ?? "unknown",
    url: row?.url ?? "",
    apiKey: "",
    enabled: row?.enabled ?? true,
    priority: String(row?.priority ?? 0),
    categories: row?.categories.join(", ") ?? "",
    definitionId: row?.definitionId ?? "",
    definitionSettings: {},
    definitionSecrets: {},
    preparedAccount: false,
    requestDelayMs: row?.requestDelayMs == null ? "" : String(row.requestDelayMs),
    requestTimeoutMs: row?.requestTimeoutMs == null ? "" : String(row.requestTimeoutMs),
    rateLimitPerHour: row?.rateLimitPerHour == null ? "" : String(row.rateLimitPerHour),
    queryLimitPerDay: row?.queryLimitPerDay == null ? "" : String(row.queryLimitPerDay),
    grabLimitPerDay: row?.grabLimitPerDay == null ? "" : String(row.grabLimitPerDay),
    minimumSeeders: row?.minimumSeeders == null ? "" : String(row.minimumSeeders),
    seedRatio: row?.seedRatio == null ? "" : String(row.seedRatio),
    seedTimeMinutes: row?.seedTimeMinutes == null ? "" : String(row.seedTimeMinutes),
    clearApiKey: false,
    proxyKind: row?.proxy?.kind ?? "none",
    proxyUrl: row?.proxy?.kind === "flaresolverr" ? (row.proxy.url ?? "") : "",
    acknowledgeRisk: row?.proxy?.kind === "flaresolverr" ? row.proxy.acknowledgeRisk === true : false,
  };
}

/** A FlareSolverr proxy can only be saved with an http(s) solver URL and the risk acknowledged. */
function proxyReady(draft: IndexerDraft): boolean {
  return (
    draft.proxyKind === "none" || (/^https?:\/\/\S+$/i.test(draft.proxyUrl.trim()) && draft.acknowledgeRisk)
  );
}

function numberValue(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function nullableNumber(value: string): number | null {
  return numberValue(value) ?? null;
}

function parseCategories(value: string): number[] {
  return [...new Set(value.split(/[\s,]+/).filter(Boolean).map(Number).filter((item) => Number.isInteger(item) && item >= 0))];
}

export function IndexerEditor({
  row,
  preset,
  effectsDisabled,
  disabledReason,
  onDone,
}: {
  row?: IndexerRow;
  /** ST044: fields a catalogue pick fills in for a new indexer */
  preset?: IndexerPreset | undefined;
  effectsDisabled: boolean;
  disabledReason: string;
  onDone?: () => void;
}) {
  const qc = useQueryClient();
  const session = useSession();
  const observe = useObserveMode({ enabled: session.data?.user.role === "admin" });
  const [draft, setDraft] = useState<IndexerDraft>(() => ({ ...draftFor(row), ...(row ? {} : preset) }));
  const [actionBaseline] = useState(() => JSON.stringify(draftFor(row)));
  // A configured FlareSolverr proxy opens advanced so its risk acknowledgement stays visible.
  const [advanced, setAdvanced] = useState(row?.proxy?.kind === "flaresolverr" || row?.requestTimeoutMs != null);
  const editing = Boolean(row);
  const set = <K extends keyof IndexerDraft>(key: K, value: IndexerDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  // ST010: a field is checked once it has been left, with the text right under it.
  const [left, setLeft] = useState<ReadonlySet<keyof IndexerDraft>>(new Set());
  const leave = (key: keyof IndexerDraft) => () => setLeft((current) => new Set(current).add(key));
  const fieldError = (key: keyof IndexerDraft): string | null => {
    if (!left.has(key)) return null;
    const value = String(draft[key]);
    switch (key) {
      case "url": return urlFieldError(value, true);
      case "proxyUrl": return draft.proxyKind === "flaresolverr" ? urlFieldError(value, true) : null;
      case "priority": return integerFieldError(value);
      case "requestTimeoutMs": return integerFieldError(value, { min: 1000, max: 120000 });
      case "requestDelayMs": case "rateLimitPerHour": case "queryLimitPerDay": case "grabLimitPerDay": return integerFieldError(value, { min: 1 });
      case "minimumSeeders": case "seedTimeMinutes": return integerFieldError(value, { min: 0 });
      case "seedRatio": return numberFieldError(value, { min: 0 });
      default: return null;
    }
  };

  const save = useMutation({
    mutationFn: () => {
      const common: Record<string, unknown> = {
        name: draft.name.trim(),
        protocol: draft.protocol,
        url: draft.url.trim(),
        enabled: draft.enabled,
        priority: numberValue(draft.priority) ?? 0,
        categories: parseCategories(draft.categories),
        ...(draft.protocol === "definition" && draft.definitionId.trim() ? { definitionId: draft.definitionId.trim() } : {}),
      };
      const definitionSettings: Record<string, string | null> = {
        ...Object.fromEntries(Object.entries(draft.definitionSettings).map(([name, value]) => [name, value === "" ? null : value])),
        ...Object.fromEntries(Object.entries(draft.definitionSecrets).filter(([, value]) => value !== "")),
      };
      if (draft.protocol === "definition" && Object.keys(definitionSettings).length > 0) common.definitionSettings = definitionSettings;
      if (editing && draft.protocol === "definition" && draft.preparedAccount) common.preparedAccount = true;
      if (draft.protocol === "rss" && (editing || draft.releaseProtocol !== "unknown")) {
        common.releaseProtocol = draft.releaseProtocol === "unknown" ? null : draft.releaseProtocol;
      }
      if (draft.protocol !== "rss" && draft.protocol !== "getcomics" && draft.apiKey.trim()) common.apiKey = draft.apiKey.trim();
      if (editing && draft.clearApiKey) common.apiKey = null;
      if (draft.proxyKind === "flaresolverr") {
        common.proxy = { kind: "flaresolverr", url: draft.proxyUrl.trim(), acknowledgeRisk: draft.acknowledgeRisk };
      } else if (editing) {
        common.proxy = null;
      }
      if (editing) {
        common.requestDelayMs = nullableNumber(draft.requestDelayMs);
        common.requestTimeoutMs = nullableNumber(draft.requestTimeoutMs);
        common.rateLimitPerHour = nullableNumber(draft.rateLimitPerHour);
        common.queryLimitPerDay = nullableNumber(draft.queryLimitPerDay);
        common.grabLimitPerDay = nullableNumber(draft.grabLimitPerDay);
        common.minimumSeeders = nullableNumber(draft.minimumSeeders);
        common.seedRatio = nullableNumber(draft.seedRatio);
        common.seedTimeMinutes = nullableNumber(draft.seedTimeMinutes);
      } else {
        const optional = {
          requestDelayMs: numberValue(draft.requestDelayMs),
          requestTimeoutMs: numberValue(draft.requestTimeoutMs),
          rateLimitPerHour: numberValue(draft.rateLimitPerHour),
          queryLimitPerDay: numberValue(draft.queryLimitPerDay),
          grabLimitPerDay: numberValue(draft.grabLimitPerDay),
          minimumSeeders: numberValue(draft.minimumSeeders),
          seedRatio: numberValue(draft.seedRatio),
          seedTimeMinutes: numberValue(draft.seedTimeMinutes),
        };
        for (const [key, value] of Object.entries(optional)) if (value !== undefined) common[key] = value;
      }
      return api(editing ? `/indexers/${row!.id}` : "/indexers", {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify(common),
      });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["indexers"] });
      if (editing) onDone?.();
      else setDraft(draftFor());
    },
  });

  const definitions = useQuery({
    queryKey: ["indexer-definitions", "catalog"],
    queryFn: () => api<{ entries: IndexerCatalogEntry[] }>("/indexers/definitions/catalog"),
    enabled: draft.protocol === "definition",
  });
  const disabling = row?.enabled === true && !draft.enabled;
  const impact = useQuery({
    queryKey: ["indexer-disable-impact", row?.id],
    enabled: disabling && !effectsDisabled,
    queryFn: () => confirmationWithDependencies(
      t("indexersPage.confirmDisable", { name: row!.name }),
      `/indexers/${encodeURIComponent(row!.id)}/dependencies`,
      "indexer"
    ),
  });
  const review = useSettingsChangeReview({
    authority: session.data?.user
      ? { actor: session.data.user.id, role: session.data.user.role }
      : undefined,
    baseline: JSON.parse(actionBaseline) as Record<string, unknown>,
    current: draft,
    revision: [
      row?.id ?? "create",
      JSON.stringify(row ?? null),
      session.data?.user.id,
      session.data?.user.role,
      observe.data?.observe,
      JSON.stringify(draft),
      disabling ? impact.data : null,
      effectsDisabled,
    ],
    canConfirm:
      (!disabling || (!impact.isFetching && !!impact.data)) &&
      !effectsDisabled &&
      session.isSuccess &&
      session.data?.user.role === "admin" &&
      observe.isSuccess &&
      observe.data?.observe === false &&
      !save.isPending,
    submit: () => save.mutate(),
    labels: Object.fromEntries(
      Object.entries({
        name: "name",
        protocol: "protocol",
        releaseProtocol: "releaseProtocol",
        url: "url",
        apiKey: "apiKey",
        enabled: "enabled",
        priority: "priority",
        categories: "categories",
        definitionId: "definitionId",
        definitionSettings: "definitionSettings",
        definitionSecrets: "definitionSecrets",
        preparedAccount: "preparedAccount",
        requestDelayMs: "requestDelayMs",
        requestTimeoutMs: "requestTimeoutMs",
        rateLimitPerHour: "rateLimitPerHour",
        queryLimitPerDay: "queryLimitPerDay",
        grabLimitPerDay: "grabLimitPerDay",
        minimumSeeders: "minimumSeeders",
        seedRatio: "seedRatio",
        seedTimeMinutes: "seedTimeMinutes",
        clearApiKey: "clearApiKey",
        proxyKind: "proxyKind",
        proxyUrl: "proxyUrl",
        acknowledgeRisk: "acknowledgeRisk",
      } as const).map(([field, key]) => [field, t(`indexersPage.${key}`)])
    ),
    title: t("settings.changeReview.title"),
    notice: disabling ? impact.data : undefined,
    confirmLabel: t("settings.changeReview.confirm"),
    cancelLabel: t("settings.changeReview.cancel"),
    unchangedLabel: t("settings.changeReview.unchanged"),
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!effectsDisabled && draft.name.trim() && draft.url.trim() && proxyReady(draft))
      review.requestReview();
  };

  return (
    <form onSubmit={submit} className="grid gap-4">
      {review.dialog}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <FormField deepLink label={t("indexersPage.protocol")} htmlFor={`${row?.id ?? "new"}-protocol`}>
          <SelectInput id={`${row?.id ?? "new"}-protocol`} value={draft.protocol} onChange={(event) => {
            const protocol = event.target.value as IndexerProtocol;
            setDraft((current) => ({
              ...current,
              protocol,
              releaseProtocol: protocol === current.protocol ? current.releaseProtocol : "unknown",
              // GetComics has one address and serves only comics: prefill both when empty.
              ...(protocol === "getcomics" && !current.url.trim() ? { url: "https://getcomics.org" } : {}),
              ...(protocol === "getcomics" && !current.categories.trim() ? { categories: "7030" } : {}),
            }));
          }} disabled={effectsDisabled}>
            <option value="torznab">{t("indexersPage.torznab")}</option>
            <option value="newznab">{t("indexersPage.newznab")}</option>
            <option value="rss">{t("indexersPage.rssFeed")}</option>
            <option value="definition">{t("indexersPage.declarativeDefinition")}</option>
            <option value="getcomics">{t("indexersPage.getcomics")}</option>
          </SelectInput>
        </FormField>
        <FormField deepLink label={t("indexersPage.name")} htmlFor={`${row?.id ?? "new"}-name`}>
          <TextInput id={`${row?.id ?? "new"}-name`} value={draft.name} onChange={(event) => set("name", event.target.value)} disabled={effectsDisabled} />
        </FormField>
        <FormField deepLink label={t("indexersPage.url")} htmlFor={`${row?.id ?? "new"}-url`} error={fieldError("url")} hint={t("indexersPage.baseApiOrFeedUrl")}>
          <TextInput id={`${row?.id ?? "new"}-url`} onBlur={leave("url")} type="url" value={draft.url} onChange={(event) => set("url", event.target.value)} placeholder="https://indexer.example/api" disabled={effectsDisabled} />
        </FormField>
        {draft.protocol === "definition" ? (
          <FormField deepLink label={t("indexersPage.definitionId")} htmlFor={`${row?.id ?? "new"}-definition`} hint={t("indexersPage.importDefinitionsSeparatelyThisField")}>
            <SelectInput id={`${row?.id ?? "new"}-definition`} value={draft.definitionId} onChange={(event) => {
              const chosen = definitions.data?.entries.find((entry) => entry.id === event.target.value);
              setDraft((current) => ({
                ...current, definitionId: event.target.value, definitionSettings: {}, definitionSecrets: {},
                // an indexer that went through a proxy still has the proxy's address
                ...(chosen?.url && current.definitionId !== chosen.id ? { url: chosen.url } : {}),
              }));
            }} disabled={effectsDisabled}>
              <option value="">{t("indexersPage.chooseDefinition")}</option>
              {draft.definitionId !== "" && !definitions.data?.entries.some((entry) => entry.id === draft.definitionId) && (
                <option value={draft.definitionId}>{draft.definitionId}</option>
              )}
              {definitions.data?.entries.map((entry) => <option key={entry.id} value={entry.id}>{entry.name === entry.id ? entry.name : `${entry.name} (${entry.id})`}</option>)}
            </SelectInput>
          </FormField>
        ) : draft.protocol !== "rss" && draft.protocol !== "getcomics" ? (
          <FormField deepLink label={t("indexersPage.apiKey")} htmlFor={`${row?.id ?? "new"}-key`} hint={editing && row?.hasApiKey ? t("indexersPage.credentialAlreadyStoredLeaveBlank") : t("indexersPage.storedEncryptedAndNeverReturned")}>
            <SecretInput id={`${row?.id ?? "new"}-key`} autoComplete="off" value={draft.apiKey} onChange={(event) => set("apiKey", event.target.value)} placeholder={editing && row?.hasApiKey ? t("indexersPage.storedUnchanged") : t("indexersPage.optional")} disabled={effectsDisabled || draft.clearApiKey} />
          </FormField>
        ) : (
          <div />
        )}
      </div>

      {draft.protocol === "rss" && (
        <FormField deepLink label={t("indexersPage.releaseTransport")} htmlFor={`${row?.id ?? "new"}-release-transport`} hint={t("indexersPage.chooseTheDownloadTypeThis")}>
          <SelectInput id={`${row?.id ?? "new"}-release-transport`} value={draft.releaseProtocol} onChange={(event) => set("releaseProtocol", event.target.value as ReleaseProtocol)} disabled={effectsDisabled}>
            <option value="unknown">{t("indexersPage.unknownReviewOnly")}</option>
            <option value="torrent">{t("indexersPage.torrent")}</option>
            <option value="usenet">{t("indexersPage.usenet")}</option>
          </SelectInput>
        </FormField>
      )}
      {draft.protocol === "getcomics" && (
        <p className="text-meta text-ink-2">{t("indexersPage.getcomicsHint")}</p>
      )}
      {draft.protocol === "definition" && (
        <>
          <IndexerDefinitionSettings
            idPrefix={row?.id ?? "new"}
            definitionId={draft.definitionId.trim()}
            indexerId={row?.id}
            values={{ ...draft.definitionSettings, ...draft.definitionSecrets }}
            onChange={(name, value, secret) => setDraft((current) => {
              const part = secret ? "definitionSecrets" : "definitionSettings";
              return { ...current, [part]: { ...current[part], [name]: value } };
            })}
            onPickUrl={(url) => set("url", url)}
            usePrepared={draft.preparedAccount}
            onUsePrepared={(use) => set("preparedAccount", use)}
            disabled={effectsDisabled}
          />
          <p className="text-meta text-ink-2">{t("indexersPage.definitionTransport", { releaseProtocol: row?.releaseProtocol ?? t("comicsPage.unknown") })}</p>
        </>
      )}

      <div className="grid gap-3 md:grid-cols-3">
        <FormField deepLink label={t("indexersPage.priority")} htmlFor={`${row?.id ?? "new"}-priority`} error={fieldError("priority")} hint={t("indexersPage.lowerValuesAreConsideredEarlier")}>
          <TextInput id={`${row?.id ?? "new"}-priority`} onBlur={leave("priority")} type="number" value={draft.priority} onChange={(event) => set("priority", event.target.value)} disabled={effectsDisabled} />
        </FormField>
        <FormField deepLink label={t("indexersPage.categories")} htmlFor={`${row?.id ?? "new"}-categories`} hint={t("indexersPage.commaSeparatedNumericTorznabNewznab")}>
          <TextInput id={`${row?.id ?? "new"}-categories`} value={draft.categories} onChange={(event) => set("categories", event.target.value)} placeholder="2000, 5000" disabled={effectsDisabled} />
        </FormField>
        <div className="flex items-end pb-1">
          <Toggle id={`${row?.id ?? "new"}-enabled`} label={t("indexersPage.enabled")} checked={draft.enabled} onChange={(value) => set("enabled", value)} disabled={effectsDisabled} />
        </div>
      </div>

      {editing && row?.hasApiKey && draft.protocol !== "rss" && (
        <label className="flex items-center gap-2 text-meta text-ink-2">
          <input type="checkbox" checked={draft.clearApiKey} onChange={(event) => set("clearApiKey", event.target.checked)} disabled={effectsDisabled} />{t("indexersPage.explicitlyRemoveTheStoredApi")}</label>
      )}

      <div>
        <Button type="button" variant="ghost" onClick={() => setAdvanced((value) => !value)} aria-expanded={advanced}>
          {advanced ? t("indexersPage.hideAdvanced") : t("indexersPage.showAdvanced")}
        </Button>
      </div>

      {advanced && (
        <div className="grid gap-3 rounded-panel border border-rule bg-interactive/30 p-4 sm:grid-cols-2 xl:grid-cols-4">
          <FormField deepLink label={t("indexersPage.requestTimeoutMs")} htmlFor={`${row?.id ?? "new"}-timeout`} error={fieldError("requestTimeoutMs")} hint={t("indexersPage.requestTimeoutHint")}>
            <TextInput id={`${row?.id ?? "new"}-timeout`} onBlur={leave("requestTimeoutMs")} type="number" min={1000} max={120000} step={1000} value={draft.requestTimeoutMs} onChange={(event) => set("requestTimeoutMs", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.requestDelayMs")} htmlFor={`${row?.id ?? "new"}-delay`} error={fieldError("requestDelayMs")} hint={t("indexersPage.minimumSpacingBetweenRequests")}>
            <TextInput id={`${row?.id ?? "new"}-delay`} onBlur={leave("requestDelayMs")} type="number" min={1} value={draft.requestDelayMs} onChange={(event) => set("requestDelayMs", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.requestsHour")} htmlFor={`${row?.id ?? "new"}-hour`} error={fieldError("rateLimitPerHour")}>
            <TextInput id={`${row?.id ?? "new"}-hour`} onBlur={leave("rateLimitPerHour")} type="number" min={1} value={draft.rateLimitPerHour} onChange={(event) => set("rateLimitPerHour", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.queriesDay")} htmlFor={`${row?.id ?? "new"}-queries`} error={fieldError("queryLimitPerDay")}>
            <TextInput id={`${row?.id ?? "new"}-queries`} onBlur={leave("queryLimitPerDay")} type="number" min={1} value={draft.queryLimitPerDay} onChange={(event) => set("queryLimitPerDay", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.grabsDay")} htmlFor={`${row?.id ?? "new"}-grabs`} error={fieldError("grabLimitPerDay")}>
            <TextInput id={`${row?.id ?? "new"}-grabs`} onBlur={leave("grabLimitPerDay")} type="number" min={1} value={draft.grabLimitPerDay} onChange={(event) => set("grabLimitPerDay", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.minimumSeeders")} htmlFor={`${row?.id ?? "new"}-seeders`} error={fieldError("minimumSeeders")}>
            <TextInput id={`${row?.id ?? "new"}-seeders`} onBlur={leave("minimumSeeders")} type="number" min={0} value={draft.minimumSeeders} onChange={(event) => set("minimumSeeders", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.seedRatio")} htmlFor={`${row?.id ?? "new"}-ratio`} error={fieldError("seedRatio")} hint={t("indexersPage.policyMetadataCarriedIntoSeed")}>
            <TextInput id={`${row?.id ?? "new"}-ratio`} onBlur={leave("seedRatio")} type="number" min={0} step="0.1" value={draft.seedRatio} onChange={(event) => set("seedRatio", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.seedTimeMinutes")} htmlFor={`${row?.id ?? "new"}-seedtime`} error={fieldError("seedTimeMinutes")}>
            <TextInput id={`${row?.id ?? "new"}-seedtime`} onBlur={leave("seedTimeMinutes")} type="number" min={0} value={draft.seedTimeMinutes} onChange={(event) => set("seedTimeMinutes", event.target.value)} disabled={effectsDisabled} />
          </FormField>
          <FormField deepLink label={t("indexersPage.proxy")} htmlFor={`${row?.id ?? "new"}-proxy`} hint={t("indexersPage.flaresolverrSolvesCloudflareChallengesOf")}>
            <SelectInput id={`${row?.id ?? "new"}-proxy`} value={draft.proxyKind} onChange={(event) => set("proxyKind", event.target.value as IndexerDraft["proxyKind"])} disabled={effectsDisabled}>
              <option value="none">{t("indexersPage.noneDirect")}</option>
              <option value="flaresolverr">{t("indexersPage.flaresolverr")}</option>
            </SelectInput>
          </FormField>
          {draft.proxyKind === "flaresolverr" && (
            <div className="grid gap-3 sm:col-span-2 xl:col-span-3">
              <FormField deepLink label={t("indexersPage.flaresolverrUrl")} htmlFor={`${row?.id ?? "new"}-proxy-url`} error={fieldError("proxyUrl")} hint={t("indexersPage.httpSAddressOfYour")}>
                <TextInput id={`${row?.id ?? "new"}-proxy-url`} onBlur={leave("proxyUrl")} type="url" value={draft.proxyUrl} onChange={(event) => set("proxyUrl", event.target.value)} placeholder="http://flaresolverr:8191" disabled={effectsDisabled} />
              </FormField>
              <label className="flex items-start gap-2 text-meta text-warning">
                <input type="checkbox" className="mt-0.5" checked={draft.acknowledgeRisk} onChange={(event) => set("acknowledgeRisk", event.target.checked)} disabled={effectsDisabled} required aria-describedby={`${row?.id ?? "new"}-proxy-risk`} />
                <span id={`${row?.id ?? "new"}-proxy-risk`}>{t("indexersPage.iUnderstandThatChromiumInside")}</span>
              </label>
            </div>
          )}
        </div>
      )}

      {!proxyReady(draft) && (
        <p className="text-meta text-warning">{t("indexersPage.flaresolverrNeedsAnHttpS")}</p>
      )}
      {effectsDisabled && <p className="text-meta text-warning">{disabledReason}</p>}
      {save.isError && (
        <p role="alert" className="text-meta text-danger">{save.error.message}</p>
      )}
<DirtyFormActions dirty={JSON.stringify(draft) !== actionBaseline} revision={JSON.stringify(draft)} busy={save.isPending} label={draft.name.trim() || t("nav.indexers")} {...(!editing ? { onCancel: () => { setDraft(draftFor()); setAdvanced(false); save.reset(); } } : {})} className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={effectsDisabled || save.isPending || (disabling && impact.isFetching) || !draft.name.trim() || !draft.url.trim() || !proxyReady(draft)} title={effectsDisabled ? disabledReason : undefined}>
          {save.isPending ? t("indexersPage.saving") : editing ? t("indexersPage.saveIndexer") : t("indexersPage.addIndexer")}
        </Button>
        {editing && (
          <Button type="button" variant="ghost" onClick={onDone}>{t("indexersPage.cancel")}</Button>
        )}
      </DirtyFormActions>
    </form>
  );
}

function IndexerHealthRow({ indexer, effectsDisabled, disabledReason, parentReady }: { indexer: IndexerRow; effectsDisabled: boolean; disabledReason: string; parentReady: () => boolean;
}) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [websiteOpen, setWebsiteOpen] = useState(false), [websiteProtected, setWebsiteProtected] = useState(false), [iconRevision, setIconRevision] = useState(0);
  const [editing, setEditing] = useState(false);
  const health = useQuery({
    queryKey: ["indexer-health", indexer.id],
    queryFn: () => api<Health>(`/indexers/${indexer.id}/health`),
    enabled: expanded,
  });
  const test = useMutation({
    mutationFn: () => api<{ ok: boolean; message?: string; requiresSearchTest?: boolean }>(`/indexers/${indexer.id}/test`, { method: "POST" }),
    onSuccess: () => {
      setExpanded(true);
      void qc.invalidateQueries({ queryKey: ["indexer-health", indexer.id] });
      void qc.invalidateQueries({ queryKey: ["indexers"] });
    },
  });
  // ST051: switching off can come with an automatic return after 24 hours or 7 days.
  const toggle = useMutation({
    mutationFn: (hours?: number | null) =>
      api(`/indexers/${indexer.id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: !indexer.enabled, ...(!indexer.enabled || hours == null ? {} : { disableForHours: hours }) }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["indexers"] }),
  });
  const remove = useMutation({
    mutationFn: () => api(`/indexers/${indexer.id}`, { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["indexers"] }),
  });
  // ST045: switch this indexer off (or back on) for one media domain through the guarded PUT.
  const disabledDomains = disabledDomainsOf(indexer);
  const switchDomain = useMutation({
    mutationFn: (next: IndexerDomain[]) => api(`/indexers/${indexer.id}`, { method: "PUT", body: JSON.stringify({ disabledDomains: next }) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["indexers"] }),
  });
  const h = health.data;

  return (
    <div className="border-b border-rule last:border-b-0">
      <LedgerRow
        state={<StateChip tone={HEALTH_TONE[indexer.state]}>{stateLabel(indexer.state)}</StateChip>}
        metrics={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span>{indexer.searches24h} {t("indexers.searches")} · {indexer.failures24h}{" "} {t("indexers.failures")}{h?.medianLatencyMs != null && t("indexersPage.ms", { medianLatencyMs: h.medianLatencyMs, p95LatencyMs: h.p95LatencyMs })}</span>
            {indexer.contribution && (
              <Tooltip content={t("indexersPage.grabsFromThisIndexerIn", { windowDays: indexer.contribution.windowDays })}><span tabIndex={0} className="rounded-control outline-none focus-visible:ring-2 focus-visible:ring-accent">
                {t("indexersPage.importedD", { imported: indexer.contribution.imported, grabs: indexer.contribution.grabs, windowDays: indexer.contribution.windowDays })}</span></Tooltip>
            )}
            <Button aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>{expanded ? t("indexersPage.less") : t("indexersPage.details")}</Button>
            <Button onClick={() => test.mutate()} aria-busy={test.isPending} disabled={effectsDisabled || websiteProtected || test.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("indexers.test") + (test.isPending ? ` · ${t("common.loading")}` : "")}</Button>
            <Button aria-expanded={websiteOpen} disabled={websiteProtected || !parentReady()} onClick={() => setWebsiteOpen(value => !value)}>{t(websiteOpen ? "indexerWebsite.close" : "indexerWebsite.open")}</Button>
            <ActionMenu accessibleLabel={t("ux.moreActionsFor", { name: indexer.name })} closeOnSelect>
              <Button aria-expanded={editing} onClick={() => setEditing((value) => !value)} disabled={effectsDisabled || websiteProtected} title={effectsDisabled ? disabledReason : undefined}>{editing ? t("indexersPage.closeEditor") : t("indexersPage.edit")}</Button>
              {indexer.enabled ? (
                DISABLE_CHOICES.map((hours) => (
                  <Button key={String(hours)} onClick={async () => {
                    const message = await confirmationWithDependencies(
                      t("indexersPage.confirmDisable", { name: indexer.name }),
                      `/indexers/${encodeURIComponent(indexer.id)}/dependencies`,
                      "indexer"
                    );
                    if (await confirmAction(message, { confirmLabel: t("indexersPage.disable") })) toggle.mutate(hours);
                  }} disabled={effectsDisabled || websiteProtected || toggle.isPending}>
                    {hours === null ? t("indexerAdmin.disableUntilOn") : t("indexerAdmin.disableFor", { duration: t(hours === 24 ? "indexerAdmin.duration.day" : "indexerAdmin.duration.week") })}
                  </Button>
                ))
              ) : (
                <Button onClick={() => toggle.mutate(null)} disabled={effectsDisabled || websiteProtected || toggle.isPending}>{t("indexersPage.enable")}</Button>
              )}
              <Button variant="danger" onClick={async () => { if (
                    await confirmDestructive(await confirmationWithDependencies(t("indexersPage.removeIndexerHistoricalSearchEvidence", { name: indexer.name }), `/indexers/${encodeURIComponent(indexer.id)}/dependencies`, "indexer"))) remove.mutate(); }} disabled={effectsDisabled || websiteProtected || remove.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("indexersPage.remove")}</Button>
            </ActionMenu>
          </div>
        }
      >
        <p className="flex min-w-0 items-center gap-1.5 font-medium">
          <IndexerFavicon id={indexer.id} name={indexer.name} revision={`${indexer.url}:${indexer.definitionId}:${iconRevision}`} />
          <span className="truncate">{indexer.name}</span> <span className="text-label uppercase text-ink-3">{indexer.protocol}</span>
          {isPrivateTracker(indexer.privacy) && (
            <span className="inline-flex items-center gap-0.5 text-meta font-normal text-ink-2"><UiIcon name="lock" className="text-meta" />{t(indexer.privacy === "private" ? "indexerAdmin.private" : "indexerAdmin.semiPrivate")}</span>
          )}
        </p>
        <p className="truncate font-mono text-meta text-ink-3">{indexer.url}</p>
        <p className="text-meta text-ink-3">{t("indexersPage.priorityRelease", { priority: indexer.priority, releaseProtocol: indexer.releaseProtocol, value: indexer.categories.length ? t("residual.categories_value0_baea51", { value0: indexer.categories.join(",") }) : "", value2: indexer.hasApiKey ? t("indexersPage.credentialStored") : "" })}</p>
        <div role="group" aria-label={t("indexerDomains.label", { name: indexer.name })} className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <span className="text-meta text-ink-3">{t("indexerDomains.title")}</span>
          {INDEXER_DOMAINS.map((domain) => (
            <Toggle
              key={domain}
              id={`${indexer.id}-domain-${domain}`}
              label={t(`indexerCoverage.domain.${domain}`)}
              checked={!disabledDomains.includes(domain)}
              onChange={(on) => switchDomain.mutate(withDomainSwitched(disabledDomains, domain, on))}
              disabled={effectsDisabled || websiteProtected || switchDomain.isPending}
            />
          ))}
        </div>
        {(() => {
          // ST052: the seed rule the tracker expects, most visible on private trackers
          const rule = indexer.releaseProtocol === "torrent" ? seedRule(indexer) : null;
          if (!rule) return isPrivateTracker(indexer.privacy) ? <p className="text-meta text-warning">{t("indexerAdmin.privateNoSeedRule")}</p> : null;
          const parts = [
            ...(rule.ratio !== null ? [t("indexerAdmin.seedRatio", { ratio: rule.ratio })] : []),
            ...(rule.hours !== null ? [t("indexerAdmin.seedHours", { hours: rule.hours })] : []),
          ];
          return <p className="text-meta text-ink-2">{t("indexerAdmin.seedRule", { rule: parts.join(t("indexerAdmin.or")) })}</p>;
        })()}
        {!indexer.enabled && indexer.reenableAt && (
          <p className="text-meta text-ink-2">{t("indexerAdmin.reenableAt", { time: formatDateTime(indexer.reenableAt) })}</p>
        )}
        {disabledDomains.length > 0 && (
          <p className="text-meta text-warning">{t("indexerDomains.offFor", { domains: disabledDomains.map((domain) => t(`indexerCoverage.domain.${domain}`)).join(", ") })}</p>
        )}
        {switchDomain.isError && (
          <p role="alert" className="text-meta text-danger">{switchDomain.error.message}</p>
        )}
        {indexer.releaseProtocol === "unknown" && (indexer.protocol === "rss" || indexer.protocol === "definition") && (
            <p className="text-meta text-warning">{t("indexersPage.releaseTransportUnknownResultsRemain", { value: indexer.protocol === "rss" ? t("indexersPage.rssIndexer") : t("indexersPage.definition") })}</p>
          )}
        {/* AU-G06: "not tested" is the row's state chip and a filter count; the sentence repeated it on every row */}
        {(() => { const silence = indexerSilence(indexer); return silence && <p className="text-meta text-warning">{indexerSilenceText(silence)}</p>; })()}
        {indexer.lastSuccessAt && (
          <p className="text-meta text-ink-3">{t("indexers.lastSuccess")} {formatDateTime(indexer.lastSuccessAt)}</p>
        )}
        {test.data?.requiresSearchTest && (
          <p role="status" className="text-meta text-ink-2">{t("indexers.providerRequiresSearch")}</p>
        )}
        {test.data && !test.data.ok && !test.data.requiresSearchTest && (
          // ST048: the type of failure and the one fix that belongs to it
          <div className="flex flex-wrap items-center gap-2">
            <StateChip tone="danger">{classifyIndexerFailure(test.data.message).label}</StateChip>
            <p className="min-w-0 truncate text-meta text-danger">{test.data.message}</p>
            {classifyIndexerFailure(test.data.message).fix && !effectsDisabled && (
              <Button variant="ghost" onClick={() => setEditing(true)}>
                {classifyIndexerFailure(test.data.message).fix}
              </Button>
            )}
          </div>
        )}
        {test.isError && (
          <p role="alert" className="text-meta text-danger">{test.error.message}</p>
        )}
        {toggle.isError && (
          <p role="alert" className="text-meta text-danger">{toggle.error.message}</p>
        )}
        {remove.isError && (
          <p role="alert" className="text-meta text-danger">{remove.error.message}</p>
        )}
        {expanded && health.isError && (
          <p role="alert" className="text-meta text-danger">{t("indexersPage.healthDetailsUnavailable", { message: health.error.message })}</p>
        )}
        {indexer.lastError && indexer.state !== "healthy" && indexer.state !== "untested" && (
          <p className="truncate text-meta text-warning">{indexer.lastError}{indexer.disabledUntil && ` · ${t("indexers.until")} ${formatDateTime(indexer.disabledUntil)}`}</p>
        )}
        <IndexerPauseNote pause={indexer.pause} />
        {expanded && <IndexerSearchTest indexerId={indexer.id} name={indexer.name} disabled={effectsDisabled || websiteProtected} disabledReason={disabledReason} />}
        {expanded && h && (
          <p className="text-meta text-ink-3">{h.lastTestAt ? t("indexersPage.test", { value: h.lastTestOk ? t("indexersPage.ok") : t("indexersPage.failed"), formatDateTime: formatDateTime(h.lastTestAt) }) : t("indexersPage.noTestRecorded")}{h.evidenceAt && t("indexersPage.evidence", { formatDateTime: formatDateTime(h.evidenceAt) })}</p>
        )}
      </LedgerRow>
      {editing && (
        <div className="bg-interactive/20 px-4 py-5">
          <IndexerEditor row={indexer} effectsDisabled={effectsDisabled || websiteProtected} disabledReason={disabledReason} onDone={() => setEditing(false)} />
        </div>
      )}
      {websiteOpen && <div className="bg-interactive/20 px-4 py-5"><IndexerWebsiteSettings indexerId={indexer.id} parentReady={parentReady} onSaved={() => setIconRevision(value => value + 1)} onProtectedChange={setWebsiteProtected} /></div>}
    </div>
  );
}

interface SearchTestResult {
  skipped: { reason: string; retryAt: string | null } | null;
  budgetBlocked: boolean;
  complete?: boolean;
  error?: string | null;
  total: number;
  results: { title: string; sizeBytes: number | null; seeders: number | null; publishDate: string | null; quality: { source: string; resolution: number | null } }[];
  durationMs: number;
}

/** ST049: one manual query sent to only this indexer, with the recognised quality and size. */
function IndexerSearchTest({ indexerId, name, disabled, disabledReason }: { indexerId: string; name: string; disabled: boolean; disabledReason: string }) {
  const [q, setQ] = useState("");
  const queryClient = useQueryClient();
  const search = useMutation({
    mutationFn: (query: string) => api<SearchTestResult>(`/indexers/${indexerId}/search-test`, { method: "POST", body: JSON.stringify({ q: query }) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["indexer-health", indexerId] });
      void queryClient.invalidateQueries({ queryKey: ["indexers"] });
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (q.trim() && !disabled) search.mutate(q.trim());
  };
  const id = `${indexerId}-search-test`;
  return (
    <section aria-label={t("indexerAdmin.searchTest.region", { name })} className="mt-2 rounded-control border border-rule p-2">
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <FormField deepLink label={t("indexerAdmin.searchTest.label")} htmlFor={id} hint={t("indexerAdmin.searchTest.hint")}>
          <TextInput id={id} value={q} maxLength={200} onChange={(event) => setQ(event.target.value)} disabled={disabled || search.isPending} />
        </FormField>
        <Button type="submit" disabled={disabled || search.isPending || !q.trim()}>{search.isPending ? t("indexerAdmin.searchTest.running") : t("indexerAdmin.searchTest.run")}</Button>
      </form>
      {disabled && <p className="mt-1 text-meta text-ink-3">{disabledReason}</p>}
      {search.isError && <p role="alert" className="mt-1 text-meta text-danger">{search.error.message}</p>}
      {search.data && (
        <div role="status" className="mt-2 text-meta">
          {search.data.skipped ? (
            <p className="text-warning">{t("indexerAdmin.searchTest.skipped", { reason: search.data.skipped.reason })}{search.data.skipped.retryAt ? ` ${t("indexerAdmin.searchTest.retryAt", { time: formatDateTime(search.data.skipped.retryAt) })}` : ""}</p>
          ) : search.data.complete === false ? (
            <p className="text-warning">{search.data.error || t("indexerAdmin.searchTest.incomplete")}</p>
          ) : (
            <p className="text-ink-2">{t("indexerAdmin.searchTest.summary", { total: search.data.total, ms: search.data.durationMs })}</p>
          )}
          {search.data.results.length > 0 && (
            <ul className="mt-1 space-y-1">
              {search.data.results.map((result, index) => (
                <li key={`${result.title}-${index}`} className="min-w-0">
                  <p className="break-words text-ink">{result.title}</p>
                  <p className="text-ink-3">
                    {[
                      result.quality.resolution ? `${result.quality.resolution}p` : t("indexerAdmin.searchTest.unknownResolution"),
                      result.quality.source === "unknown" ? t("indexerAdmin.searchTest.unknownSource") : result.quality.source,
                      result.sizeBytes != null ? formatBytes(result.sizeBytes) : t("indexerAdmin.searchTest.unknownSize"),
                      ...(result.seeders != null ? [t("indexerAdmin.searchTest.seeders", { count: result.seeders })] : []),
                    ].join(" · ")}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/** ST050: the search order as a ranked list; moving a row rewrites only the priorities it needs. */
function IndexerPriorityOrder({ rows, disabled }: { rows: IndexerRow[]; disabled: boolean }) {
  const qc = useQueryClient();
  const move = useMutation({
    mutationFn: async (writes: { id: string; priority: number }[]) => {
      for (const write of writes) await api(`/indexers/${write.id}`, { method: "PUT", body: JSON.stringify({ priority: write.priority }) });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["indexers"] }),
  });
  const ordered = priorityOrder(rows);
  return (
    <details className="mt-5 border-t border-rule py-4">
      <summary className="cursor-pointer text-ui font-semibold">{t("indexerAdmin.order.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("indexerAdmin.order.hint")}</p>
      <ol className="mt-2 space-y-1" aria-label={t("indexerAdmin.order.title")}>
        {ordered.map((row, index) => (
          <li key={row.id} className="flex min-w-0 items-center gap-2 text-ui">
            <span className="w-6 shrink-0 text-right tabular-nums text-ink-3">{index + 1}.</span>
            <span className="min-w-0 flex-1 truncate">{row.name}</span>
            <span className="shrink-0 text-meta text-ink-3">{t("indexerAdmin.order.priority", { priority: row.priority })}</span>
            <Button variant="ghost" aria-label={t("indexerAdmin.order.up", { name: row.name })} disabled={disabled || move.isPending || index === 0} onClick={() => move.mutate(movePriority(rows, row.id, "up"))}>{t("indexerAdmin.order.upShort")}</Button>
            <Button variant="ghost" aria-label={t("indexerAdmin.order.down", { name: row.name })} disabled={disabled || move.isPending || index === ordered.length - 1} onClick={() => move.mutate(movePriority(rows, row.id, "down"))}>{t("indexerAdmin.order.downShort")}</Button>
          </li>
        ))}
      </ol>
      {move.isError && <p role="alert" className="mt-1 text-meta text-danger">{move.error.message}</p>}
    </details>
  );
}

export function IndexersPage() {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const [stateFilter, setStateFilter] = useState<"all" | IndexerState>("all");
  const [sort, setSort] = useState<"name" | "state" | "priority" | "lastSuccess">("state");
  const [preset, setPreset] = useState<{ value: IndexerPreset; seq: number } | null>(null);
  const indexers = useQuery({
    queryKey: ["indexers", stateFilter, sort],
    queryFn: ({ signal }) => api<{ indexers: IndexerRow[]; total: number; counts: Record<string, number> }>(`/indexers?state=${stateFilter}&sort=${sort}`, { signal }),
  });
  const testAll = useMutation({
    mutationFn: () => api<{ tested: number; passed: number; failed: number; skipped?: number }>("/indexers/test-all", { method: "POST" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["indexers"] });
      void qc.invalidateQueries({ queryKey: ["indexer-health"] });
    },
  });
  const observe = useObserveMode({ enabled: isAdmin });
  const effectsDisabled = !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true || indexers.isPending || indexers.isError;
  const disabledReason = !isAdmin
    ? t("indexersPage.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("indexersPage.shadowObserveDeniesIndexerConfiguration")
      : indexers.isError
        ? t("indexersPage.indexerConfigurationCouldNotBe")
        : t("indexersPage.runtimeAndIndexerStateMust");

  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("indexersPage.acquisitionSources")}
        title={t("indexers.title")}
        subtitle={t("indexersPage.configureSearchSourcesThenUse")}
      />

      {observe.data?.observe && (
        <p className="mt-5 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-warning">{t("indexersPage.shadowObserveIsActiveExisting")}</p>
      )}

      <IndexerBudgetUsage />

      {/* FE053 / FE054: unique imports per indexer and time from airing to available (on request) */}
      {isAdmin ? <IndexerValuePanel /> : null}

      {/* FE055: per download client and tracker, the last 30 days of grabs (on request) */}
      {isAdmin ? <DownloadScorecardPanel /> : null}

      {/* ST043: where each indexer came from and what still depends on Prowlarr (admin, read-only) */}
      <ProwlarrDependencyPanel compareLink />

      {/* ST046: per domain, how many healthy indexers search it (only from the complete list) */}
      {stateFilter === "all" && indexers.data && indexers.data.indexers.length === indexers.data.total && indexers.data.total > 0 && (
        <section aria-labelledby="indexer-coverage-title" className="mt-5 border-t border-rule py-4">
          <h2 id="indexer-coverage-title" className="text-ui font-semibold">{t("indexerCoverage.title")}</h2>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5">
            {indexerCoverage(indexers.data.indexers).map((entry) => (
              <li key={entry.domain} className={`flex items-center gap-1 text-ui ${entry.healthy === 0 ? "text-warning" : "text-ink-2"}`}>
                {entry.healthy === 0 && <UiIcon name="warning" />}
                {t("indexerCoverage.entry", { domain: t(`indexerCoverage.domain.${entry.domain}`), count: entry.healthy })}
              </li>
            ))}
          </ul>
          {indexerCoverage(indexers.data.indexers).some((entry) => entry.healthy === 0) && (
            <p className="mt-2 text-meta text-ink-3">
              {/* AU-G05: name the media types that are never searched and the usual cause */}
              {t("indexerCoverage.gapNamed", { domains: indexerCoverage(indexers.data.indexers).filter((entry) => entry.healthy === 0).map((entry) => t(`indexerCoverage.domain.${entry.domain}`)).join(", ") })}{" "}
              {t("indexerCoverage.gapCause")}{" "}
              <a href="#add-indexer" className="text-accent underline">{t("indexerCoverage.add")}</a>
            </p>
          )}
        </section>
      )}

      {/* ST045: every enabled indexer is switched off for a domain — it is never searched */}
      {stateFilter === "all" && indexers.data && indexers.data.indexers.length === indexers.data.total && domainsSwitchedOffEverywhere(indexers.data.indexers).length > 0 && (
        <p role="status" className="mt-5 flex items-start gap-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-warning">
          <UiIcon name="warning" />
          {t("indexerDomains.nowhere", { domains: domainsSwitchedOffEverywhere(indexers.data.indexers).map((domain) => t(`indexerCoverage.domain.${domain}`)).join(", ") })}
        </p>
      )}

      {stateFilter === "all" && indexers.data && indexers.data.indexers.length === indexers.data.total && indexers.data.total > 1 && (
        <IndexerPriorityOrder rows={indexers.data.indexers} disabled={effectsDisabled} />
      )}

      <section id="indexers" className="mt-8 scroll-mt-6">
        <SectionLabel trailing={indexers.data ? stateFilter === "all" ? String(indexers.data.total) : `${indexers.data.indexers.length} / ${indexers.data.total}` : undefined}>{t("indexers.configured")}</SectionLabel>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap gap-1.5 text-meta" role="group" aria-label={t("indexers.filter.label")}>
            {(["all", ...STATES] as const).map((state) => {
              const count = state === "all" ? indexers.data?.total : indexers.data?.counts[state];
              return (
                <button key={state} type="button" aria-pressed={stateFilter === state} onClick={() => setStateFilter(state)} className={`rounded-control px-2.5 py-1 ${stateFilter === state ? "border border-accent/60 bg-accent-muted font-medium text-ink" : "border border-rule bg-raised text-ink-3 hover:border-accent/50 hover:text-ink"}`}>
                  {state === "all" ? t("indexers.state.all") : stateLabel(state)}{count !== undefined && count > 0 ? ` ${count}` : ""}
                </button>
              );
            })}
          </div>
          <label className="flex items-center gap-1.5 text-meta text-ink-3">
            <span>{t("indexers.sort.label")}</span>
            <select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)} className="rounded-control border border-rule bg-interactive px-2 py-1 text-meta">
              <option value="state">{t("indexers.sort.state")}</option>
              <option value="name">{t("indexers.sort.name")}</option>
              <option value="priority">{t("indexers.sort.priority")}</option>
              <option value="lastSuccess">{t("indexers.sort.lastSuccess")}</option>
            </select>
          </label>
          <Button onClick={() => testAll.mutate()} disabled={effectsDisabled || testAll.isPending} title={effectsDisabled ? disabledReason : undefined}>{testAll.isPending ? t("indexers.testAll.running") : t("indexers.testAll")}</Button>
          {testAll.data && (
            <span className="text-meta text-ink-3" role="status">
              {t("indexers.testAll.result", { passed: testAll.data.passed, failed: testAll.data.failed, tested: testAll.data.tested })}
              {!!testAll.data.skipped && <> · {t("indexers.testAll.needsSearch", { count: testAll.data.skipped })}</>}
            </span>
          )}
          {testAll.error && (
            <span className="text-meta text-danger" role="alert">{testAll.error.message}</span>
          )}
        </div>

        {indexers.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : indexers.isError ? (
          <div className="py-3"><p role="alert" className="text-sm text-danger">{indexers.error instanceof Error ? indexers.error.message : t("indexersPage.indexerConfigurationIsUnavailable")}</p><Button className="mt-3" onClick={() => void indexers.refetch()}>{t("indexersPage.retry")}</Button></div>
        ) : (indexers.data?.indexers.length ?? 0) === 0 ? (
          <p className="py-3 text-sm text-ink-3">{stateFilter === "all" ? t("indexers.empty") : t("indexers.filter.none")}</p>
        ) : (
          indexers.data?.indexers.map((indexer) => (
            <IndexerHealthRow key={indexer.id} indexer={indexer} effectsDisabled={effectsDisabled} disabledReason={disabledReason} parentReady={() => { const state = qc.getQueryState<{ indexers: IndexerRow[] }>(["indexers", stateFilter, sort]); return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && state.data?.indexers.some(value => value.id === indexer.id && value.url === indexer.url && value.definitionId === indexer.definitionId) === true; }} />))
        )}
      </section>

      <section id="add-indexer" className="mt-10 scroll-mt-6">
        <Panel title={t("indexersPage.addIndexer")} description={t("indexersPage.startWithTheCommonConnection")}>
          {isAdmin && <IndexerCatalogPicker onPick={(value) => setPreset((current) => ({ value, seq: (current?.seq ?? 0) + 1 }))} />}
          <IndexerEditor key={preset?.seq ?? 0} preset={preset?.value} effectsDisabled={effectsDisabled} disabledReason={disabledReason} />
        </Panel>
        {isAdmin && (
          <IndexerDefinitionsPanel effectsDisabled={effectsDisabled} disabledReason={disabledReason} />
        )}
      </section>
    </div>
  );
}
