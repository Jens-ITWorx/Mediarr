import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  PipelineStation,
  PipelineStationId,
  PipelineStationsResponse,
} from "@mediarr/contracts";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "./api.js";
import { formatNumber } from "./format.js";
import { createLiveBatcher, liveActivityBus } from "./live-updates.js";
import { t, type MessageKey } from "../i18n/messages.js";

/** The five stations in the order a title passes them; each is a page of its own. */
export const STATIONS: readonly { id: PipelineStationId; to: string; label: MessageKey }[] = [
  { id: "wanted", to: "/wanted", label: "chain.wanted" },
  { id: "choice", to: "/explorer", label: "chain.choice" },
  { id: "download", to: "/downloads", label: "chain.download" },
  { id: "import", to: "/workbench", label: "chain.import" },
  { id: "subtitles", to: "/subtitles", label: "chain.subtitles" },
];

export function stationForPath(pathname: string): PipelineStationId | null {
  return STATIONS.find(({ to }) => pathname === to || pathname.startsWith(`${to}/`))?.id ?? null;
}

/** "1.204", "10.000+" when the walk stopped early, "—" while the number is not known. */
export function stationCount(station: PipelineStation | undefined): string {
  if (!station || station.count === null) return "—";
  return `${formatNumber(station.count)}${station.capped ? "+" : ""}`;
}

export function stationNote(
  station: PipelineStation | undefined,
  importedLastWeek: number | null
): string {
  if (!station) return t("chain.note.unread");
  if (station.unknown) return t(`chain.unknown.${station.unknown}`);
  if (station.attention > 0)
    return station.id === "import"
      ? t("chain.note.importOverdue", { count: formatNumber(station.attention) })
      : t(station.attention === 1 ? "chain.note.attentionOne" : "chain.note.attention", {
          count: formatNumber(station.attention),
        });
  if (station.id === "import" && station.count === 0 && importedLastWeek !== null)
    return t("chain.note.importedWeek", { count: formatNumber(importedLastWeek) });
  return t(`chain.note.${station.id}.${station.count === 0 ? "none" : "some"}`);
}

/** Read often while something moves or the first count is still being made, slowly at rest. */
export function stationsPollMs(data: PipelineStationsResponse | undefined): number {
  if (data?.stations.some((station) => station.unknown === "counting")) return 2_000;
  return data?.stations.some((station) => station.running) ? 10_000 : 60_000;
}

export const STATIONS_QUERY_KEY = ["activity", "stations"] as const;

export function useStations() {
  const session = useSession();
  const client = useQueryClient();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const enabled = scope !== null && !session.data?.mfaEnrollmentRequired;
  const query = useQuery({
    queryKey: [...STATIONS_QUERY_KEY, ...(scope ?? [null, null])],
    queryFn: async ({ signal }) => {
      const body = await api<PipelineStationsResponse>("/activity/stations", { signal });
      // every page draws this read: an answer without stations is "not known", never a crash
      if (!Array.isArray(body?.stations)) throw new Error(t("chain.note.failed"));
      return body;
    },
    enabled,
    refetchInterval: (current) => stationsPollMs(current.state.data),
  });
  // a live event means a number may have moved; a burst of events becomes one read
  useEffect(() => {
    if (!enabled) return undefined;
    const batch = createLiveBatcher<string>(
      () => void client.invalidateQueries({ queryKey: STATIONS_QUERY_KEY }),
      (event) => event,
      1_000
    );
    const off = liveActivityBus.subscribe(() => batch.push("activity"));
    return () => {
      off();
      batch.cancel();
    };
  }, [client, enabled]);
  return query;
}
