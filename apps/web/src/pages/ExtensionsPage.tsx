import { AcquisitionSources } from "../components/AcquisitionSources.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  Button,
  EmptyState,
  LedgerRow,
  PageHeader,
  StateChip,
  type StateTone,
} from "../components/ui/index.js";
import { t } from "../i18n/messages.js";

interface ExtensionStatus {
  id: string;
  state: "healthy" | "degraded" | "unavailable";
  detail: string | null;
  checkedAt: string | null;
  failures: number;
}
interface Extension {
  id: string;
  displayName: string;
  version: string;
  kinds: string[];
  capabilities: string[];
  permissions: string[];
  secretKeys?: string[];
  homepage?: string;
  /** Mediarr versions the extension declares it works with (TODO 264) */
  mediarrVersions?: string;
  status: ExtensionStatus | null;
  /** absent on older servers: treat as enabled */
  enabled?: boolean;
  /** what disabling stops; null for a core seam that cannot be switched off */
  disableEffect?: string | null;
}

const TONE: Record<ExtensionStatus["state"], StateTone> = {
  healthy: "success",
  degraded: "warning",
  unavailable: "danger",
};

/**
 * Plugin Manager (master TODO 319): every statically linked extension with its version, declared
 * kinds, capabilities and permissions, secret names (never values), health and failure count.
 * Extensions ship with Mediarr releases, so updates arrive with a Mediarr update.
 */
export function ExtensionsPage() {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ["extensions"],
    queryFn: () => api<{ extensions: Extension[] }>("/extensions"),
  });
  const check = useMutation({
    mutationFn: (id: string) =>
      api<{ status: ExtensionStatus | null }>(`/extensions/${encodeURIComponent(id)}/health`),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["extensions"] }),
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api(`/extensions/${encodeURIComponent(id)}/enabled`, {
        method: "PUT",
        body: JSON.stringify({ enabled }),
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["extensions"] }),
  });
  const extensions = list.data?.extensions ?? [];
  return (
    <div className="mx-auto max-w-5xl px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("extensions.eyebrow")}
        title={t("extensions.title")}
        subtitle={t("extensions.subtitle")}
      />
      {list.isPending && (
        <p role="status" className="py-4 text-sm text-ink-3">
          {t("extensions.loading")}
        </p>
      )}
      {list.isError && (
        <p role="alert" className="py-4 text-sm text-danger">
          {t("extensions.error")}
        </p>
      )}
      {list.isSuccess && extensions.length === 0 && (
        <EmptyState
          title={t("extensions.empty")}
          description={t("extensions.empty.hint")}
        />
      )}
      {check.isError && (
        <p role="alert" className="py-2 text-sm text-danger">
          {check.error.message}
        </p>
      )}
      <div className="mt-3">
        {extensions.map((extension) => {
          const status = extension.status;
          return (
            <LedgerRow
              key={extension.id}
              state={
                <StateChip tone={status ? TONE[status.state] : "neutral"}>
                  {status ? status.state.toUpperCase() : t("extensions.unknown")}
                </StateChip>
              }
              metrics={
                status && status.failures > 0
                  ? t(status.failures === 1 ? "extensions.failures.one" : "extensions.failures.other", {
                      count: status.failures,
                    })
                  : ""
              }
            >
              <div className="min-w-0 space-y-1">
                <p className="text-ui">
                  <span className="font-medium">{extension.displayName}</span>{" "}
                  <span className="text-meta text-ink-3">
                    {extension.id} · v{extension.version}
                    {extension.mediarrVersions
                      ? t("extensions.mediarrVersions", { versions: extension.mediarrVersions })
                      : t("extensions.ships")}
                  </span>
                </p>
                <p className="text-meta text-ink-3">
                  {t("extensions.kinds", {
                    kinds: extension.kinds.join(", ") || t("extensions.none"),
                    capabilities: extension.capabilities.join(", ") || t("extensions.none"),
                  })}
                </p>
                <p className="text-meta text-ink-3">
                  {t("extensions.permissions", {
                    permissions: extension.permissions.join(", ") || t("extensions.none"),
                  })}
                  {extension.secretKeys?.length
                    ? t("extensions.secrets", { secrets: extension.secretKeys.join(", ") })
                    : ""}
                </p>
                {status?.detail && (
                  <p className="break-words text-meta text-ink-2">{status.detail}</p>
                )}
                <p className="text-meta text-ink-3">
                  {status?.checkedAt
                    ? t("extensions.checked", { at: formatDateTime(status.checkedAt) })
                    : t("extensions.notChecked")}
                </p>
                <Button
                  disabled={check.isPending}
                  aria-label={t("extensions.check.label", { name: extension.displayName })}
                  onClick={() => check.mutate(extension.id)}
                >
                  {t("extensions.check")}
                </Button>
                {extension.disableEffect ? (
                  <label className="flex items-start gap-2 text-meta">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={extension.enabled !== false}
                      disabled={toggle.isPending}
                      onChange={(event) =>
                        toggle.mutate({ id: extension.id, enabled: event.target.checked })
                      }
                    />
                    <span>
                      {t("extensions.enabled")}
                      <span className="block text-ink-3">
                        {t("extensions.whenOff", { effect: extension.disableEffect })}
                      </span>
                    </span>
                  </label>
                ) : null}
                {toggle.error && toggle.variables?.id === extension.id && (
                  <p role="alert" className="text-meta text-danger">
                    {toggle.error.message}
                  </p>
                )}
              </div>
            </LedgerRow>
          );
        })}
      </div>
      <AcquisitionSources />
    </div>
  );
}
