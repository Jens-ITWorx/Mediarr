import { t } from "../i18n/messages.js";

/**
 * SN086: a push button ("Search again") opens the app on `/?pushAction=search&ref=movie:…`. The app
 * then ASKS before anything happens; the search itself runs through the normal guarded route.
 * Only a movie or episode ref with a well-formed id is accepted; anything else is ignored.
 */
export const PUSH_ACTION_PARAMS = ["pushAction", "ref", "jobId"] as const;
const SEARCHABLE_REF = /^(movie|episode):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function pushActionFromSearch(search: string): { kind: "search"; ref: string } | null {
  const params = new URLSearchParams(search);
  if (params.get("pushAction") !== "search") return null;
  const ref = params.get("ref")?.trim().toLowerCase() ?? "";
  return SEARCHABLE_REF.test(ref) ? { kind: "search", ref } : null;
}

/** A push carries only an opaque own-job identifier. The authenticated preview decides authority. */
export function pushJobRetryFromSearch(search: string): { kind: "retry"; jobId: string } | null {
  const params = new URLSearchParams(search);
  if (params.get("pushAction") !== "retry") return null;
  const jobId = params.get("jobId")?.toLowerCase() ?? "";
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(jobId) ? { kind: "retry", jobId } : null;
}

/** What the search confirmation says when the server answers with a refusal or another failure. */
export function pushSearchOutcome(error: unknown): "observe" | "failed" {
  const code = (error as { apiError?: { code?: unknown } } | null)?.apiError?.code;
  return code === "EFFECT_DENIED" ? "observe" : "failed";
}

/** VI085: one item a notice can name (from GET /resource-notices). */
export interface ResourceNotice {
  ref: string;
  title: string;
  href: string | null;
  posterUrl: string | null;
  quality: string | null;
}

export function parseResourceNotices(raw: unknown): ResourceNotice[] {
  const items = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item): ResourceNotice[] => {
    const value = item as Partial<Record<keyof ResourceNotice, unknown>>;
    if (typeof value.ref !== "string" || typeof value.title !== "string" || !value.title) return [];
    const href = typeof value.href === "string" && value.href.startsWith("/") && !value.href.startsWith("//") ? value.href : null;
    const posterUrl = typeof value.posterUrl === "string" && value.posterUrl.startsWith("/api/v1/artwork/") ? value.posterUrl : null;
    return [{ ref: value.ref, title: value.title.slice(0, 200), href, posterUrl, quality: typeof value.quality === "string" ? value.quality.slice(0, 40) : null }];
  });
}

function liveEvent(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** The id of a live activity event (for dedupe across streams), or null. */
export function liveEventId(raw: unknown): string | null {
  const id = (liveEvent(raw) as { id?: unknown } | null)?.id;
  return typeof id === "string" && id.length <= 200 ? id : null;
}

/** The ref an `import.completed` live event names, or null for anything else. */
export function importedRef(raw: unknown): string | null {
  const value = liveEvent(raw) as { type?: unknown; resourceRef?: unknown } | null;
  if (!value || value.type !== "import.completed" || typeof value.resourceRef !== "string") return null;
  return /^(movie|episode):[0-9a-f-]{36}$/i.test(value.resourceRef) ? value.resourceRef.toLowerCase() : null;
}

/**
 * VI085: the toast after imports. One named title shows its quality and poster with Open; several
 * imports in one window become "3 titles imported". `count` is how many imports arrived, which can
 * exceed the titles Mediarr could name.
 */
export function importNoticeToast(
  items: readonly ResourceNotice[],
  count: number
): { title: string; detail?: string; posterUrl?: string; href?: string } | null {
  if (count <= 0) return null;
  if (count === 1) {
    const item = items[0];
    if (!item) return { title: t("importNotice.one") };
    return {
      title: t("importNotice.named", { title: item.title }),
      ...(item.quality ? { detail: item.quality } : {}),
      ...(item.posterUrl ? { posterUrl: item.posterUrl } : {}),
      ...(item.href ? { href: item.href } : {}),
    };
  }
  const named = items.slice(0, 3).map((item) => item.title);
  return {
    title: t("importNotice.many", { count }),
    ...(named.length ? { detail: named.join(", ") + (count > named.length ? " …" : "") } : {}),
  };
}
