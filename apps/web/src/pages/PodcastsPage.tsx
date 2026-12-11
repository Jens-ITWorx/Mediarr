import { formatDate } from "../lib/format.js";
import { UiIcon } from "../components/UiIcon.js";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, ApiRequestError } from "../lib/api.js";
import { useSession } from "../auth.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { t } from "../i18n/messages.js";
import { Button, PosterCard, PosterGrid, StateChip, TextInput, Toggle } from "../components/ui/index.js";
import { MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { useObserveMode } from "../lib/observe-mode.js";

/**
 * Podcasts (master TODO 106–123): search a public directory OR paste a feed URL, preview what the
 * feed contains, choose retention/backfill, subscribe. Every card opens the show's detail page.
 */
interface PodcastShow {
  identityId: string;
  title: string;
  author: string | null;
  imageUrl: string | null;
  monitored: boolean;
  paused: boolean;
  retentionKeepRecent: number | null;
  counts: { all: number; downloaded: number; wanted: number; skipped: number; failed: number };
  latestPublishedAt: string | null;
  lastError: string | null;
}
interface SearchResult {
  id: number | null;
  title: string;
  author: string | null;
  feedUrl: string;
  artworkUrl: string | null;
  genres: string[];
  episodeCount: number | null;
  latestReleaseAt: string | null;
  explicit: boolean | null;
  subscribed: boolean;
}
interface Preview {
  feedUrl: string;
  redirectedTo: string | null;
  requiresAuth: boolean;
  show: { title: string; author: string | null; description: string | null; imageUrl: string | null; categories: string[]; explicit: boolean | null };
  episodeCount: number;
  withEnclosure: number;
  latestPublishedAt: string | null;
  oldestPublishedAt: string | null;
  hasChapters: boolean;
  hasTranscripts: boolean;
  latest: { title: string; publishedAt: string | null; durationSeconds: number | null; episodeType: string | null }[];
  alreadySubscribed: boolean;
  showId: string | null;
}

/** Feed markup becomes React text only; no feed HTML or external resources enter the DOM. */
export function podcastDescription(value: string | null): string {
  if (!value) return "";
  const entities: Record<string,string> = {amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" ",ndash:"–",mdash:"—",hellip:"…",rsquo:"’",lsquo:"‘",ldquo:"“",rdquo:"”",copy:"©"};
  return value.slice(0,50_000).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] !== "#") return entities[entity.toLowerCase()] ?? match;
    const point = entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2),16) : Number(entity.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : "�";
  }).replace(/<(script|style|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?(?:p|div|li|h[1-6]|br|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "").replace(/[ \t]+/g," ").replace(/ *\n */g,"\n").replace(/\n{3,}/g,"\n\n").trim();
}
export function PodcastArtwork({url,className="h-24 w-24"}:{url:string|null;className?:string}) {
  const [failed,setFailed]=useState<string|null>(null);
  const safeUrl=url?.startsWith("/api/v1/artwork/") ? url:null;
  return <div className={`${className} flex shrink-0 flex-col items-center justify-center overflow-hidden rounded-panel border border-rule bg-interactive text-ink-3`}>
    {safeUrl && failed !== safeUrl ? <img src={safeUrl} alt="" loading="lazy" decoding="async" onError={()=>setFailed(safeUrl)} className="h-full w-full object-cover" /> : <><UiIcon name="podcasts" className="text-heading" /><span className="px-1 text-center text-meta leading-tight">{t("podcastsPage.noArtwork")}</span></>}
  </div>;
}

function fmtDate(iso: string | null): string {
  return iso && Number.isFinite(Date.parse(iso)) ? formatDate(iso) : "—";
}

export function PodcastsPage() {
  const qc = useQueryClient();
  const session = useSession();
  const observe = useObserveMode();
  const canSubscribe = session.data?.user.role === "admin" && observe.isSuccess && !observe.data.observe;
  const subscribeReason = session.data?.user.role !== "admin"
    ? t("podcastsPage.administratorAccessIsRequiredTo")
    : observe.data?.observe ? t("podcastsPage.previewWorksInObserveSubscribing")
      : t("podcastsPage.waitingForTheRuntimeMode");
  const podcasts = useQuery({ queryKey: ["podcasts"], queryFn: () => api<{ shows: PodcastShow[] }>("/podcasts") });

  const [typed, setTyped] = useState("");
  const q = useDebouncedValue(typed.trim(), 350);
  const isUrl = /^https?:\/\//i.test(q);
  const search = useQuery({
    queryKey: ["podcast-search", q],
    queryFn: () => api<{ results: SearchResult[] }>(`/podcasts/search?q=${encodeURIComponent(q)}&limit=12`),
    enabled: q.length >= 2 && !isUrl,
  });

  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retention, setRetention] = useState("");
  const [authUser, setAuthUser] = useState("");
  const [authPass, setAuthPass] = useState("");
  const [backfill, setBackfill] = useState(false);
  const [backfillNewest, setBackfillNewest] = useState("25");

  const previewFeed = useMutation({
    mutationFn: (feedUrl: string) =>
      api<Preview>("/podcasts/preview", { method: "POST", body: JSON.stringify({ feedUrl, ...(authUser.trim() ? { feedAuth: { username: authUser.trim(), password: authPass } } : {}) }) }),
    onSuccess: (data) => {
      setPreview(data);
      setError(null);
    },
    onError: (cause: unknown) => setError(cause instanceof ApiRequestError ? cause.message : t("podcasts.subscribe.failed")),
  });

  const subscribe = useMutation({
    mutationFn: (feedUrl: string) =>
      api<{ showId: string }>("/podcasts", {
        method: "POST",
        body: JSON.stringify({
          feedUrl,
          retentionKeepRecent: retention.trim() ? Number(retention) : null,
          ...(authUser.trim() ? { feedAuth: { username: authUser.trim(), password: authPass } } : {}),
          backfill,
          ...(backfill && backfillNewest.trim() ? { backfillNewest: Number(backfillNewest) } : {}),
        }),
      }),
    onSuccess: () => {
      setPreview(null);
      setTyped("");
      setAuthUser("");
      setAuthPass("");
      setError(null);
      void qc.invalidateQueries({ queryKey: ["podcasts"] });
      void qc.invalidateQueries({ queryKey: ["podcast-search"] });
    },
    onError: (cause: unknown) => setError(cause instanceof ApiRequestError ? cause.message : t("podcasts.subscribe.failed")),
  });

  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (isUrl) previewFeed.mutate(q);
  };

  const finder = (
    <div className="mt-2 grid gap-3">
      <form onSubmit={onSubmit} className="flex flex-wrap items-center gap-2">
        <TextInput
          type="search"
          aria-label={t("podcasts.find.label")}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={t("podcasts.find.placeholder")}
          autoComplete="off"
          className="w-full max-w-xl"
        />
        {isUrl && (
          <Button type="submit" variant="primary" disabled={previewFeed.isPending}>
            {previewFeed.isPending ? t("podcasts.preview.working") : t("podcasts.preview.submit")}
          </Button>
        )}
      </form>
      <p className="text-meta text-ink-3">{t("podcasts.find.hint")}</p>
      {isUrl && (
        <details className="text-meta">
          <summary className="cursor-pointer text-ink-3">{t("podcasts.auth.summary")}</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <TextInput value={authUser} onChange={(e) => setAuthUser(e.target.value)} placeholder={t("podcasts.auth.username")} aria-label={t("podcasts.auth.username")} autoComplete="off" className="w-44" />
            <TextInput type="password" value={authPass} onChange={(e) => setAuthPass(e.target.value)} placeholder={t("podcasts.auth.password")} aria-label={t("podcasts.auth.password")} autoComplete="new-password" className="w-44" />
            <span className="text-ink-3">{t("podcasts.auth.hint")}</span>
          </div>
        </details>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {!isUrl && q.length >= 2 && (
        <div className="rounded-panel border border-rule">
          {search.isPending ? (
            <p className="px-4 py-3 text-ui text-ink-3">{t("podcasts.search.working")}</p>
          ) : search.isError ? (
            <p className="px-4 py-3 text-ui text-danger">{t("podcasts.search.failed")}</p>
          ) : search.data && search.data.results.length === 0 ? (
            <p className="px-4 py-3 text-ui text-ink-3">{t("podcasts.search.empty", { q })}</p>
          ) : (
            <ul aria-label={t("podcasts.search.results")} className="divide-y divide-rule">
              {(search.data?.results ?? []).map((r) => (
                <li key={`${r.id ?? r.feedUrl}`} className="flex items-center gap-3 px-3 py-2">
                  <PodcastArtwork url={r.artworkUrl} className="h-14 w-14" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-ui font-medium">{r.title}</p>
                    <p className="truncate text-meta text-ink-3">
                      {[r.author, r.genres.slice(0, 2).join(", "), r.episodeCount != null ? t("podcasts.search.episodes", { count: r.episodeCount }) : null, r.latestReleaseAt ? t("podcasts.search.latest", { date: fmtDate(r.latestReleaseAt) }) : null, r.explicit ? t("podcasts.explicit") : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  {r.subscribed ? (
                    <StateChip tone="success">{t("podcasts.search.subscribed")}</StateChip>
                  ) : (
                    <Button variant="secondary" onClick={() => previewFeed.mutate(r.feedUrl)} disabled={previewFeed.isPending}>
                      {t("podcasts.preview.submit")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {preview && (
        <section aria-label={t("podcasts.preview.title")} className="rounded-panel border border-rule-strong bg-raised p-4">
          <div className="flex flex-wrap gap-4">
            <PodcastArtwork url={preview.show.imageUrl} className="h-28 w-28" />
            <div className="min-w-0 flex-1">
              <h2 className="text-body font-semibold">{preview.show.title}</h2>
              <p className="text-meta text-ink-3">
                {[preview.show.author, preview.show.categories.join(", "), preview.show.explicit ? t("podcasts.explicit") : null].filter(Boolean).join(" · ")}
              </p>
              {podcastDescription(preview.show.description) && <details className="mt-3 text-ui text-ink-2"><summary className="cursor-pointer font-medium text-accent">{t("podcastsPage.aboutThisPodcast")}</summary><p className="mt-2 max-h-48 overflow-y-auto whitespace-pre-line break-words leading-relaxed">{podcastDescription(preview.show.description)}</p></details>}
              {preview.redirectedTo && <p className="mt-1 text-meta text-warning">{t("podcasts.preview.redirected", { url: preview.redirectedTo })}</p>}
              {preview.requiresAuth && <p className="mt-1 text-meta text-ink-3">{t("podcasts.preview.authStored")}</p>}
              <p className="mt-2 text-meta text-ink-3">
                {t("podcasts.preview.stats", { episodes: preview.episodeCount, audio: preview.withEnclosure, oldest: fmtDate(preview.oldestPublishedAt), latest: fmtDate(preview.latestPublishedAt) })}
                {preview.hasChapters ? ` · ${t("podcasts.preview.chapters")}` : ""}
                {preview.hasTranscripts ? ` · ${t("podcasts.preview.transcripts")}` : ""}
              </p>
              <p className="mt-4 text-label font-medium uppercase tracking-label text-accent">{t("podcastsPage.latestEpisodesInThisFeed")}</p>
              <ul className="mt-2 divide-y divide-rule rounded-panel border border-rule text-meta text-ink-2">
                {preview.latest.map((e) => (
                  <li key={`${e.title}-${e.publishedAt}`} className="flex flex-wrap justify-between gap-x-3 gap-y-1 px-3 py-2">
                    <span className="min-w-0 break-words">
                    {fmtDate(e.publishedAt)} · {e.title}
                    {e.episodeType && e.episodeType !== "full" ? ` (${e.episodeType})` : ""}</span>
                    {e.durationSeconds != null && <span className="shrink-0 text-meta text-ink-3">{t("podcastsPage.min", { round: Math.round(e.durationSeconds / 60) })}</span>}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          {preview.alreadySubscribed ? (
            <p className="mt-3 text-ui">
              {t("podcasts.preview.already")}{" "}
              {preview.showId && (
                <Link to="/podcasts/$id" params={{ id: preview.showId }} className="text-accent underline">
                  {t("podcasts.preview.open")}
                </Link>
              )}
            </p>
          ) : (
            <div className="mt-4 grid gap-3 md:grid-cols-[auto_auto_1fr] md:items-end">
              <label className="grid gap-1 text-meta">
                <span className="text-ink-3">{t("podcasts.settings.retention")}</span>
                <input
                  type="number"
                  min={1}
                  value={retention}
                  onChange={(e) => setRetention(e.target.value)}
                  placeholder={t("podcasts.settings.retention.unlimited")}
                  className="w-40 rounded-panel border border-rule bg-canvas px-2 py-1.5 text-meta outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
              </label>
              <div className="grid gap-1 text-meta">
                <Toggle id="podcast-backfill" label={t("podcasts.settings.backfill")} checked={backfill} onChange={setBackfill} />
                {backfill && (
                  <label className="flex items-center gap-2 text-ink-3">
                    {t("podcasts.settings.backfillNewest")}
                    <input
                      type="number"
                      min={1}
                      max={1000}
                      value={backfillNewest}
                      onChange={(e) => setBackfillNewest(e.target.value)}
                      className="w-20 rounded-panel border border-rule bg-canvas px-2 py-1 text-meta outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    />
                  </label>
                )}
              </div>
              <div className="flex gap-2 md:justify-end">
                <Button variant="ghost" onClick={() => setPreview(null)}>
                  {t("common.cancel")}
                </Button>
                <Button variant="primary" onClick={() => subscribe.mutate(preview.feedUrl)} disabled={!canSubscribe || subscribe.isPending} title={!canSubscribe ? subscribeReason : undefined}>
                  {subscribe.isPending ? t("podcasts.subscribe.working") : t("podcasts.subscribe.submit")}
                </Button>
              </div>
              {!canSubscribe && <p className="text-meta text-ink-3 md:col-span-3">{subscribeReason}</p>}
            </div>
          )}
        </section>
      )}
    </div>
  );

  return (
    <MediaLibraryStack
      title={t("nav.podcasts")}
      storageKey="mediarr.podcasts.density"
      query={podcasts}
      count={podcasts.data?.shows.length}
      isEmpty={(d) => d.shows.length === 0}
      emptyText={t("podcasts.empty")}
      toolbar={finder}
      renderGrid={(data, dense) => (
        <PosterGrid dense={dense} minCardWidth={220}>
          {data.shows.map((s) => (
            <Link key={s.identityId} to="/podcasts/$id" params={{ id: s.identityId }} className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent">
              <PosterCard
                aspect="square"
                title={s.title}
                subtitle={[s.author, t("podcasts.card.counts", { downloaded: s.counts.downloaded, all: s.counts.all })].filter(Boolean).join(" · ")}
                posterUrl={s.imageUrl}
                state={
                  s.lastError ? (
                    <StateChip tone="danger">{t("podcasts.card.error")}</StateChip>
                  ) : s.counts.wanted > 0 ? (
                    <StateChip tone="wanted">{t("podcasts.card.wanted", { count: s.counts.wanted })}</StateChip>
                  ) : s.monitored && !s.paused ? (
                    <StateChip tone="success">{t("library.state.monitored")}</StateChip>
                  ) : (
                    <StateChip tone="neutral">{t("library.state.unmonitored")}</StateChip>
                  )
                }
              />
            </Link>
          ))}
        </PosterGrid>
      )}
    />
  );
}
