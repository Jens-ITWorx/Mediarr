/**
 * FS121: stop following a Wanted row, with Undo. Only targets with a proven, narrow write are
 * offered: a movie (bulk monitor endpoint, one id) and an episode of the series its link names.
 * Any other domain gets no button rather than a guessed endpoint.
 */
export interface FollowRequest {
  path: string;
  method: "POST" | "PATCH";
  body: Record<string, unknown>;
  target: { kind: "movie" | "series"; id: string };
  /** the response must prove exactly this */
  expect: "updated-one" | "monitored";
}

export function followRequest(
  item: { resourceRef: string | null; href: string },
  monitored: boolean
): FollowRequest | null {
  const ref = item.resourceRef ?? "";
  const movie = /^movie:([^:/?#\s]+)$/.exec(ref);
  if (movie)
    return {
      path: "/movies/bulk",
      method: "POST",
      body: { ids: [movie[1]], action: monitored ? "monitor" : "unmonitor" },
      target: { kind: "movie", id: movie[1]! },
      expect: "updated-one",
    };
  const episode = /^episode:([^:/?#\s]+)$/.exec(ref);
  const series = /^\/series\/([^/?#\s]+)$/.exec(item.href);
  if (episode && series)
    return {
      path: `/series/${encodeURIComponent(series[1]!)}/episodes/${encodeURIComponent(episode[1]!)}`,
      method: "PATCH",
      body: { monitored },
      target: { kind: "series", id: series[1]! },
      expect: "monitored",
    };
  return null;
}

/** Fail closed: only the exact proof the endpoint promises counts as done. */
export function followResponseProves(request: FollowRequest, response: unknown, monitored: boolean): boolean {
  if (!response || typeof response !== "object") return false;
  const value = response as Record<string, unknown>;
  return request.expect === "updated-one" ? value.updated === 1 : value.ok === true && value.monitored === monitored;
}
