import { useEffect, useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import {
  readListeningConnections,
  readListeningGapPreview,
  type ListeningGapChoice,
  type ListeningGapPreview,
  type ListeningPeriod,
} from "../lib/listening-gaps.js";
import { t } from "../i18n/messages.js";
import { Button, ExactTime, FormField, QueryErrorState, SelectInput } from "./ui/index.js";
export function ListeningGapPanel({
  onReview,
}: {
  onReview: (choice: ListeningGapChoice, opener: HTMLButtonElement) => void;
}) {
  const session = useSession(),
    scope = mixedReadScope(session.isSuccess ? session.data : undefined),
    [open, setOpen] = useState(false);
  if (!scope || session.data?.user.role !== "admin") return null;
  return (
    <details
      className="rounded-control border border-rule p-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">
        {t("listeningGaps.title")}
      </summary>
      {open && (
        <CurrentListeningGapPanel key={JSON.stringify(scope)} scope={scope} onReview={onReview} />
      )}
    </details>
  );
}
export function ListeningGapFacts({ value }: { value: ListeningGapPreview }) {
  return (
    <div className="space-y-2 text-meta">
      <p>{t("listeningGaps.scope", { period: t(`listeningGaps.period.${value.period}`) })}</p>
      <p>
        {t("listeningGaps.observed")}{" "}
        <ExactTime at={value.observedAt}>{formatDateTime(value.observedAt)}</ExactTime>
      </p>
      {(value.incomplete || value.artists.some((row) => row.incomplete)) && (
        <p role="status" className="text-warning">
          {t("listeningGaps.incomplete", { count: value.inspectedArtists })}
        </p>
      )}
      <p className="text-ink-3">{t("listeningGaps.evidence")}</p>
    </div>
  );
}
function CurrentListeningGapPanel({
  scope,
  onReview,
}: {
  scope: readonly [string, boolean];
  onReview: (choice: ListeningGapChoice, opener: HTMLButtonElement) => void;
}) {
  const qc = useQueryClient(),
    id = useId(),
    alive = useRef(true),
    controller = useRef<AbortController | null>(null),
    lock = useRef(false);
  const [integrationId, setIntegrationId] = useState(""),
    [period, setPeriod] = useState<ListeningPeriod>("3month"),
    [limit, setLimit] = useState(10),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false),
    [value, setValue] = useState<ListeningGapPreview | null>(null);
  const current = () =>
    alive.current &&
    isCurrentMixedReadScope(qc, scope) &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const ready = current(),
    key = ["listening-gap-connections", ...scope];
  const connections = useQuery({
    queryKey: key,
    enabled: ready,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const result = readListeningConnections(await api<unknown>("/integrations", { signal }));
      signal.throwIfAborted();
      if (!current() || !result) throw new Error();
      return result;
    },
  });
  const choices =
      ready && connections.isSuccess && !connections.isFetching ? connections.data : null,
    selected = choices?.find((row) => row.id === integrationId);
  const known = () => {
    const state = qc.getQueryState(key),
      data = qc.getQueryData<NonNullable<ReturnType<typeof readListeningConnections>>>(key);
    return (
      current() &&
      selected &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated &&
      data?.some((row) => row.id === selected.id && row.revision === selected.revision)
    );
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!ready) {
      controller.current?.abort();
      setValue(null);
    }
  }, [ready]);
  async function load() {
    if (busy || lock.current || !known() || !selected) return;
    lock.current = true;
    setBusy(true);
    setValue(null);
    setFailed(false);
    const abort = new AbortController();
    controller.current = abort;
    const timer = setTimeout(() => abort.abort(), 60000);
    try {
      const result = readListeningGapPreview(
        await api<unknown>(
          `/integrations/${encodeURIComponent(selected.id)}/music-listening-gaps/preview`,
          { method: "POST", body: JSON.stringify({ period, limit }), signal: abort.signal }
        ),
        selected.id,
        period,
        limit
      );
      abort.signal.throwIfAborted();
      if (!known() || !result) throw new Error();
      setValue(result);
    } catch {
      if (alive.current && controller.current === abort) setFailed(true);
    } finally {
      clearTimeout(timer);
      if (alive.current && controller.current === abort) {
        controller.current = null;
        lock.current = false;
        setBusy(false);
      }
    }
  }
  function clear() {
    setValue(null);
    setFailed(false);
  }
  return (
    <div className="mt-3 space-y-3">
      <p className="text-meta text-ink-3">{t("listeningGaps.intro")}</p>
      {connections.isFetching && <p role="status">{t("common.loading")}</p>}
      {connections.isError && (
        <QueryErrorState
          error={null}
          code="LISTENING-SOURCES"
          onRetry={() => void connections.refetch()}
        />
      )}
      {choices?.length === 0 && <p className="text-meta">{t("listeningGaps.noConnections")}</p>}
      {choices && (
        <div className="grid gap-3 sm:grid-cols-3">
          <FormField htmlFor={`${id}-source`} label={t("listeningGaps.connection")}>
            <SelectInput
              id={`${id}-source`}
              value={integrationId}
              disabled={busy}
              onChange={(event) => {
                if (lock.current) return;
                clear();
                setIntegrationId(event.target.value);
              }}
            >
              <option value="">{t("listeningGaps.choose")}</option>
              {choices.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField htmlFor={`${id}-period`} label={t("listeningGaps.period")}>
            <SelectInput
              id={`${id}-period`}
              value={period}
              disabled={busy}
              onChange={(event) => {
                if (lock.current) return;
                const next = event.target.value;
                if (["1month", "3month", "6month", "12month"].includes(next)) {
                  clear();
                  setPeriod(next as ListeningPeriod);
                }
              }}
            >
              {(["1month", "3month", "6month", "12month"] as const).map((option) => (
                <option key={option} value={option}>
                  {t(`listeningGaps.period.${option}`)}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField htmlFor={`${id}-limit`} label={t("listeningGaps.limit")}>
            <SelectInput
              id={`${id}-limit`}
              value={limit}
              disabled={busy}
              onChange={(event) => {
                if (lock.current) return;
                const next = Number(event.target.value);
                if ([3, 5, 10].includes(next)) {
                  clear();
                  setLimit(next);
                }
              }}
            >
              {[3, 5, 10].map((option) => (
                <option key={option} value={option}>
                  {formatNumber(option)}
                </option>
              ))}
            </SelectInput>
          </FormField>
        </div>
      )}
      <Button variant="secondary" disabled={busy || !known()} onClick={() => void load()}>
        {t(busy ? "listeningGaps.loading" : "listeningGaps.preview")}
      </Button>
      {failed && <QueryErrorState error={null} code="LISTENING-RECOMMENDATIONS" />}
      {value && known() && (
        <>
          <ListeningGapFacts value={value} />
          {value.artists.length === 0 && <p className="text-meta">{t("listeningGaps.empty")}</p>}
          <ul className="divide-y divide-rule">
            {value.artists.map((row, index) => (
              <li key={row.artistMbid ?? `${index}:${row.name}`} className="space-y-2 py-3">
                <p className="text-ui font-medium">
                  {row.name}{" "}
                  <span className="font-normal text-ink-3">
                    · {t("listeningGaps.count", { count: formatNumber(row.playCount) })}
                  </span>
                </p>
                {row.incomplete && (
                  <p className="text-meta text-warning">{t("listeningGaps.artistIncomplete")}</p>
                )}
                {row.status === "unresolved" && (
                  <p className="text-meta text-warning">{t("listeningGaps.unresolved")}</p>
                )}
                {row.reasonCode && (
                  <details className="text-meta text-ink-3">
                    <summary className="min-h-11 cursor-pointer md:min-h-0">
                      {t("musicCounts.reason")}
                    </summary>
                    <p>{row.reasonCode}</p>
                  </details>
                )}
                {row.status === "ready" && row.recommendations.length === 0 && (
                  <p className="text-meta text-ink-3">{t("listeningGaps.noRecommendations")}</p>
                )}
                <ul className="space-y-2">
                  {row.recommendations.map((item) => (
                    <li
                      key={item.releaseGroupMbid}
                      className="flex flex-wrap items-center justify-between gap-2 text-meta"
                    >
                      <span>
                        {item.title}
                        {item.year !== null ? ` (${item.year})` : ""}
                      </span>
                      <Button
                        variant="ghost"
                        disabled={busy || !known() || !row.artistMbid}
                        onClick={(event) => {
                          if (!known() || !row.artistMbid) return;
                          onReview(
                            {
                              artistMbid: row.artistMbid,
                              artistName: row.name,
                              releaseGroupMbid: item.releaseGroupMbid,
                            },
                            event.currentTarget
                          );
                        }}
                      >
                        {t("listeningGaps.review")}
                      </Button>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="text-meta">
        <Link to="/integrations" hash="listening-servers" className="text-accent underline">
          {t("listeningGaps.configure")}
        </Link>
      </p>
    </div>
  );
}
