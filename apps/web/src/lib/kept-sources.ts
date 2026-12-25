import type { MessageKey } from "../i18n/messages.js";
import type { SourceReadiness } from "./cutover-readiness.js";

/** GET /migration/source-links: a kept donor link, never with its key. */
export interface SourceLinkView {
  id: string;
  app: string;
  location: string;
  enabled: boolean;
  pathMappings: { from: string; to: string }[];
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: "ok" | "failed" | "waiting" | null;
  lastDetail: string | null;
}

/** GET /migration/source-links/local: keys prepared on the server, shown without them. */
export interface LocalSourceLinksReview {
  revision: string;
  links: { app: string; location: string; pathMappings: { from: string; to: string }[] | null }[];
}

/** Opted-in donor instances (settings applied) that are not kept yet. */
export function keepableSources(
  readiness: SourceReadiness | null,
  kept: readonly SourceLinkView[]
): { app: string; location: string }[] {
  if (!readiness) return [];
  const known = new Set(kept.map((link) => `${link.app}|${link.location}`));
  return readiness.apps.flatMap((app) =>
    app.instances
      .filter((instance) => instance.optedIn && !known.has(`${app.app}|${instance.location}`))
      .map((instance) => ({ app: app.app, location: instance.location }))
  );
}

export function sourceLinkStatusKey(link: SourceLinkView): MessageKey {
  if (!link.enabled) return "keptSources.status.paused";
  switch (link.lastStatus) {
    case "ok": return "keptSources.status.ok";
    case "failed": return "keptSources.status.failed";
    case "waiting": return "keptSources.status.waiting";
    default: return "keptSources.status.pending";
  }
}

/** GET /migration/source-items/missing: an item a kept source no longer lists. */
export interface MissingSourceItem {
  sourceApp: string;
  sourceLocation: string;
  itemKey: string;
  kind: "movie" | "series" | "season" | "artist" | "album";
  resourceRef: string;
  title: string;
  missingSince: string;
}

/** Where the item lives in Mediarr. */
export function missingItemHref(item: Pick<MissingSourceItem, "resourceRef">): string {
  const [kind, id] = item.resourceRef.split(":");
  switch (kind) {
    case "movie": return `/movie/${id}`;
    case "series":
    case "season": return `/series/${id}`;
    case "artist": return `/music/artists/${id}`;
    case "album": return "/music";
    default: return "/";
  }
}
