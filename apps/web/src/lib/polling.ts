/**
 * Conditional polling (audit W11). Heavy reads used to poll at a fixed fast interval forever. A
 * query built with `pollWhileActive` polls fast only while its last answer shows work in flight,
 * slowly otherwise (so background work started elsewhere still shows up), and not at all after a
 * failed read — the page's own Retry is the recovery path, not an endless failing poll.
 */
export const IDLE_POLL_MS = 60_000;

export function pollWhileActive<T>(
  isActive: (data: T) => boolean,
  activeMs: number,
  idleMs: number | false = IDLE_POLL_MS
): (query: { state: { data: T | undefined; status: string } }) => number | false {
  return (query) => {
    if (query.state.status === "error") return false;
    const data = query.state.data;
    if (data === undefined) return false;
    return isActive(data) ? activeMs : idleMs;
  };
}

/** Representation states that change on their own while a search or transfer is in flight. */
const ACTIVE_REPRESENTATION_STATES = new Set(["searching", "downloading"]);

export function hasActiveRepresentation(data: {
  representations?: readonly { status: string }[] | null;
}): boolean {
  return (data.representations ?? []).some((rep) => ACTIVE_REPRESENTATION_STATES.has(rep.status));
}

/** Grab states that are still moving (the download client is working on them). */
const ACTIVE_DOWNLOAD_STATES = new Set(["sent", "downloading", "queued", "importing"]);

export function hasActiveDownload(data: { downloads?: readonly { status: string }[] | null }): boolean {
  return (data.downloads ?? []).some((download) => ACTIVE_DOWNLOAD_STATES.has(download.status));
}

/**
 * Detail responses that carry the server's W11 in-flight marker (artist, game, podcast show,
 * collection). A response without the marker (an older server mid-deploy) counts as idle.
 */
export function hasActiveDetail(data: { activity?: { active: boolean } | null }): boolean {
  return data.activity?.active === true;
}
