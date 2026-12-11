import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatRecent } from "../lib/format.js";
import {
  SETTINGS_HISTORY_AREAS,
  actionLabel,
  actorText,
  areaLabel,
  areaSection,
  fieldsText,
  parseSettingsHistory,
  type SettingsHistoryEntry,
  type SettingsHistoryPage,
} from "../lib/settings-history.js";
import { Button, ExactTime, QueryErrorState, SectionLabel, SelectInput } from "./ui/index.js";

function HistoryRow({ entry, now }: { entry: SettingsHistoryEntry; now: number }) {
  const section = areaSection(entry.area);
  return (
    <li className="grid gap-0.5 border-b border-rule py-2 last:border-b-0">
      <p className="flex flex-wrap items-baseline gap-x-2 text-ui text-ink">
        <span className="font-medium">{areaLabel(entry.area)}</span>
        <span>{actionLabel(entry.action)}</span>
        <span className="text-ink-2">
          {t("settingsHistory.by")} <span className="font-medium text-ink">{actorText(entry)}</span>
        </span>
      </p>
      <p className="flex flex-wrap gap-x-3 text-meta text-ink-2">
        <ExactTime at={entry.at}>{formatRecent(entry.at, now)}</ExactTime>
        {entry.fields.length > 0 && (
          <span className="[overflow-wrap:anywhere]">{t("settingsHistory.fields", { fields: fieldsText(entry.fields) })}</span>
        )}
        {section && (
          <Link to={section.to} hash={section.hash} className="text-accent underline">
            {t("settingsHistory.open")}
          </Link>
        )}
      </p>
    </li>
  );
}

/** ST003: who changed which settings when, from the central history. Values are never shown. */
export function SettingsHistory() {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const admin = session.data?.user.role === "admin";
  const [area, setArea] = useState("");
  const history = useInfiniteQuery({
    queryKey: ["settings-history", actor, area],
    enabled: admin && actor !== null,
    initialPageParam: null as string | null,
    getNextPageParam: (page: SettingsHistoryPage) => page.next,
    queryFn: async ({ pageParam, signal }): Promise<SettingsHistoryPage> => {
      const params = new URLSearchParams({ limit: "50" });
      if (area) params.set("area", area);
      if (pageParam) params.set("cursor", pageParam);
      return parseSettingsHistory(await api<unknown>(`/settings/history?${params.toString()}`, { signal }));
    },
  });
  if (!admin) return null;
  const now = Date.now();
  const entries = history.data?.pages.flatMap((page: SettingsHistoryPage) => page.entries) ?? [];
  return (
    <section id="settings-history" className="mt-8 scroll-mt-6" aria-labelledby="settings-history-title">
      <SectionLabel>
        <span id="settings-history-title">{t("settingsHistory.title")}</span>
      </SectionLabel>
      <p className="text-meta text-ink-3">{t("settingsHistory.hint")}</p>
      <label className="mt-3 flex flex-wrap items-center gap-2 text-ui text-ink">
        <span>{t("settingsHistory.filter")}</span>
        <SelectInput value={area} onChange={(event) => setArea(event.target.value)} className="w-auto">
          <option value="">{t("settingsHistory.allAreas")}</option>
          {SETTINGS_HISTORY_AREAS.map((key) => (
            <option key={key} value={key}>
              {areaLabel(key)}
            </option>
          ))}
        </SelectInput>
      </label>
      {history.isPending && (
        <p className="py-3 text-ui text-ink-3" role="status" aria-live="polite">
          {t("settingsHistory.loading")}
        </p>
      )}
      {history.isError && <QueryErrorState error={history.error} onRetry={() => void history.refetch()} />}
      {history.isSuccess && entries.length === 0 && (
        <p className="py-3 text-ui text-ink-2">{t(area ? "settingsHistory.emptyArea" : "settingsHistory.empty")}</p>
      )}
      {entries.length > 0 && (
        <ul className="mt-2 rounded-panel border border-rule bg-raised px-4">
          {entries.map((entry) => (
            <HistoryRow key={entry.id} entry={entry} now={now} />
          ))}
        </ul>
      )}
      {history.hasNextPage && (
        <Button className="mt-3" onClick={() => void history.fetchNextPage()} disabled={history.isFetchingNextPage}>
          {t("settingsHistory.older")}
        </Button>
      )}
    </section>
  );
}
