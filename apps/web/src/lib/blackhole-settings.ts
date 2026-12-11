/** Missing protocol is the legacy torrent Blackhole; read and submit use the same default. */
export function blackholeProtocol(settings: Record<string, unknown> | undefined): "torrent" | "usenet" {
  return settings?.protocol === "usenet" ? "usenet" : "torrent";
}
