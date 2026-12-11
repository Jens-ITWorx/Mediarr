import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { accountMediaTypes, domainAllowedForMediaTypes, navAllowedForMediaTypes } from "../lib/account-media-types.js";
import { SETTINGS_SECTIONS, matchesSettingsQuery } from "../pages/settings-sections.js";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { paletteSearchesPeople, parsePeople, personHref } from "../lib/people.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { ALL_NAV } from "../AppShell.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { UiIcon } from "./UiIcon.js";
import { paletteHitState, publicLibraryHits, relatedHits, relatedKinds, unavailableResourceDomains, type LibraryResourceHit, type PaletteHitState } from "../lib/resource-search.js";
import { PALETTE_NAV_LIMIT, groupHeadings, highlightMatch, noResultTargets, paletteGroup, opensInNewContext, pageFilterTarget, paletteDomains, paletteKeepsNav, palettePrivateAllowed, paletteSearchesLibrary, parsePaletteQuery, quickPickIndex, recalledPaletteQuery } from "../lib/palette-query.js";
import { Button, StateChip } from "./ui/index.js";
import { forgivingMatch, narrowByYear, parseReleaseName, splitYearAndSeason } from "../lib/forgiving-search.js";
import { useSystemBackClose } from "../lib/system-back.js";
import { flashTarget } from "../lib/flash-target.js";
import { useSession } from "../auth.js";
import { speechRecognitionCtor, transcriptOf, type SpeechRecognitionLike } from "../lib/voice-search.js";
import { loadPaletteRecent, rememberPaletteQuery, savePaletteRecent } from "../lib/palette-recent.js";
import { TASK_TARGET, lastRunAt, lastRunFailed, matchingTasks, paletteLoadsTasks, type PaletteSchedule } from "../lib/palette-tasks.js";
import { pastedPath, readPathOwner } from "../lib/palette-path.js";
import { statusLabel } from "../lib/status-catalog.js";
import { formatRecent } from "../lib/format.js";

const KIND_ICONS: Record<string, string> = {
  setting: "settings",
  movie: "movie", series: "tv", album: "album", artist: "person", book: "menu_book",
  audiobook: "headphones", game: "sports_esports", comic: "menu_book", podcast: "podcasts",
  periodical: "newspaper", person: "person", track: "music_note", creator: "smart_display", nav: "arrow_forward", page: "filter_list", task: "schedule", owner: "folder_open",
};

const PALETTE_STATE_ICONS: Record<PaletteHitState["kind"], string> = {
  available: "check_circle",
  wanted: "search",
  downloading: "download",
  unmonitored: "visibility_off",
};

/** Global command palette (Ctrl/Cmd-K): navigation + library search in one surface. */
/** Words people use for a page that are not in its label, including the *arr tools it replaces. */
const NAV_SYNONYMS: Record<string, readonly string[]> = {
  "/movies": ["radarr", "film"],
  "/series": ["sonarr", "tv", "serie"],
  "/music": ["lidarr", "album", "artiest"],
  "/books": ["readarr", "ebook", "epub"],
  "/audiobooks": ["audiobookshelf", "m4b"],
  "/comics": ["mylar", "kapowarr", "strip"],
  "/subtitles": ["bazarr", "ondertitel"],
  "/downloads": ["qbittorrent", "sabnzbd", "deluge", "transmission", "wachtrij", "queue"],
  "/calendar": ["kalender", "ical", "binnenkort"],
  "/wanted": ["ontbrekend", "missing", "cutoff"],
};

/** SN039: the last palette search of this page load, kept in memory only. */
let lastPaletteQuery: { query: string; at: number } | null = null;

/** SN052, SN063: open the palette from anywhere with a query already typed. */
export const PALETTE_OPEN_EVENT = "mediarr:palette";
export function openPaletteWith(query: string): void {
  window.dispatchEvent(new CustomEvent<string>(PALETTE_OPEN_EVENT, { detail: query }));
}

export function CommandPalette({
  open,
  onOpenChange: setOpen,
  seed = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** a query to open with instead of the remembered one */
  seed?: string | null;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const router = useRouter();
  const listId = useId();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const session = useSession();
  const adult = session.data?.features?.adult;
  const actor = session.data?.user?.id;
  // SN097: the media types this account sees (null = all)
  const mediaTypes = useMemo(() => accountMediaTypes(session.data?.preferences?.mediaTypes), [session.data?.preferences?.mediaTypes]);
  // SN051: recent searches belong to this account and can be cleared
  const [recent, setRecent] = useState<string[]>([]);
  // MA080: a microphone fills the field where the browser offers speech recognition
  const [Recognition] = useState(() => (typeof window === "undefined" ? null : speechRecognitionCtor(window)));
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  useEffect(() => {
    if (!open) recognitionRef.current?.abort();
  }, [open]);
  const listen = (): void => {
    if (!Recognition) return;
    if (listening) {
      recognitionRef.current?.abort();
      return;
    }
    const recognition = new Recognition();
    recognition.lang = document.documentElement.lang || "en";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event) => {
      const text = transcriptOf(event);
      if (text) {
        setQuery(text);
        setSelected(0);
      }
    };
    recognition.onerror = () => setListening(false);
    recognition.onend = () => {
      setListening(false);
      recognitionRef.current = null;
      inputRef.current?.focus();
    };
    recognitionRef.current = recognition;
    setListening(true);
    try {
      recognition.start();
    } catch {
      setListening(false);
      recognitionRef.current = null;
    }
  };
  useEffect(() => {
    if (open) setRecent(loadPaletteRecent(actor));
  }, [open, actor]);

  // SN036: "f dune", "s ", "m ", "b " and "# " narrow the palette to one kind of result.
  const parsed = parsePaletteQuery(query);
  // SN054: a pasted release name searches for the title it names
  const release = parseReleaseName(parsed.text);
  const domains = paletteDomains(parsed.scope ?? (release ? (release.series ? "series" : "movie") : null));
  // SN050: "dune 2021" searches for "dune" and keeps the 2021 hits
  const typed = splitYearAndSeason(parsed.text);
  const q = useDebouncedValue(release ? release.title : typed.title, 200);
  const library = useQuery({
    queryKey: ["palette", "resources", q, domains],
    queryFn: ({ signal }) => api<{ items: LibraryResourceHit[]; unavailable?: unknown }>(
      `/library/resources?q=${encodeURIComponent(q)}&limit=12${domains ? `&domains=${encodeURIComponent(domains)}` : ""}`, { signal }
    ),
    enabled: open && paletteSearchesLibrary({ scope: parsed.scope, text: q }),
    staleTime: 30_000,
  });

  // SN047: authors, narrators and artists by name, each opening their page across the library
  const people = useQuery({
    queryKey: ["palette", "people", q],
    queryFn: async ({ signal }) => parsePeople(await api<unknown>(`/people?q=${encodeURIComponent(q.trim())}`, { signal })) ?? [],
    enabled: open && !release && paletteSearchesPeople(parsed.scope, q),
    staleTime: 30_000,
    retry: false,
  });
  // SN043: recurring system tasks with their last run (administrators, once something is typed)
  const role = session.data?.user?.role;
  const tasks = useQuery({
    queryKey: ["palette", "schedules", actor],
    queryFn: ({ signal }) => api<{ schedules: PaletteSchedule[] }>("/system/schedules", { signal }),
    enabled: open && paletteLoadsTasks(role, q, parsed.scope),
    staleTime: 60_000,
    retry: false,
  });
  // SN055: a pasted file path asks who owns that file (administrators)
  const path = pastedPath(parsed.text);
  const owner = useQuery({
    queryKey: ["palette", "path-owner", path, actor],
    queryFn: async ({ signal }) => readPathOwner(await api<unknown>(`/ownership/path?path=${encodeURIComponent(path ?? "")}`, { signal })),
    enabled: open && role === "admin" && path !== null,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        // Another dialog is on top: the palette would open underneath it and take the keyboard.
        if (!open && document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        setOpen(!open);
        setSelected(0);
      }
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  useSystemBackClose(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    // SN039: a search from the last few minutes comes back selected, so typing replaces it. The
    // field still holds it from the last opening; an older one is cleared.
    if (seed) setQuery(seed);
    else if (!recalledPaletteQuery(lastPaletteQuery, Date.now())) setQuery("");
    setSelected(0);
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [open, seed]);

  useEffect(() => {
    if (open) lastPaletteQuery = { query, at: Date.now() };
  }, [open, query]);

  const results = useMemo(() => {
    const { scope, text: rawText } = parsePaletteQuery(query);
    const releaseName = parseReleaseName(rawText);
    const terms = splitYearAndSeason(rawText);
    const text = releaseName ? releaseName.title : terms.title;
    const needle = text.toLowerCase();
    const nav = [
      ...ALL_NAV.map((item) => ({
        kind: "nav" as const,
        label: item.label ?? (item.key ? t(item.key) : item.to),
        to: item.to,
        requires: item.requires,
      })),
      ...(role === "admin"
        ? [{ kind: "nav" as const, label: t("onboarding.title"), to: "/onboarding", requires: undefined }]
        : []),
    ].filter(
      (n) =>
        palettePrivateAllowed(scope, n.requires, adult) &&
        navAllowedForMediaTypes(n.to, mediaTypes) &&
        paletteKeepsNav(scope, n.to) &&
        !releaseName &&
        (!needle ||
          // SN035: accents and a small typo are forgiven ("dowloads", "agnda")
          forgivingMatch(n.label, needle) ||
          scope === "private" ||
          (NAV_SYNONYMS[n.to] ?? []).some(
            (word) => word.includes(needle) || needle.includes(word) || forgivingMatch(word, needle)
          ))
    );
    // SN054: the title a release name names, as a library list search (it offers Add when absent)
    const releaseEntry = releaseName
      ? [
          {
            kind: "nav" as const,
            label: t("palette.releaseName", {
              title: releaseName.year ? `${releaseName.title} (${releaseName.year})` : releaseName.title,
            }),
            to: `${releaseName.series ? "/series" : "/movies"}?q=${encodeURIComponent(releaseName.title)}`,
          },
        ]
      : [];
    // Settings are findable by what people call them, including the names of the *arr tools.
    const settings =
      needle && (scope === null || scope === "settings")
        ? SETTINGS_SECTIONS.filter((section) => matchesSettingsQuery(section, needle, (key) => t(key))).map(
            (section) => ({ kind: "setting" as const, label: t(section.labelKey), to: `${section.to}#${section.hash}` })
          )
        : [];
    const hits = scope === "settings" || text !== q ? [] : library.data?.items ?? [];
    const media = narrowByYear(publicLibraryHits(hits).filter((hit) => domainAllowedForMediaTypes(hit.domain, mediaTypes)), releaseName ? releaseName.year : terms.year).flatMap(hit => {
      // SN109: a hit with linked media says "+ book, soundtrack" and offers each linked item below it
      const linked = relatedHits(hit.related);
      return [
        {
          kind: hit.domain as string,
          label: `${hit.title}${hit.subtitle ? ` · ${hit.subtitle}` : ""}${hit.year ? ` (${hit.year})` : ""}`,
          to: hit.to,
          state: paletteHitState(hit.state),
          related: relatedKinds(linked),
        },
        ...linked.map((item) => ({
          kind: item.kind,
          label: t("palette.relatedItem", { title: item.title }),
          to: item.to,
          state: null,
          related: [] as string[],
        })),
      ];
    });
    const personEntries =
      scope === "settings" || releaseName || text !== q || path
        ? []
        : (people.data ?? []).slice(0, 5).map((person) => ({
            kind: "person" as const,
            label: `${person.name} · ${person.roles.map((role) => t(`person.role.${role}`)).join(", ")}`,
            to: personHref(person.name),
          }));
    // SN041: on a library list the first option filters that list rather than the whole app.
    const page = scope === null && !releaseName ? pageFilterTarget(pathname, rawText) : null;
    const pageEntry = page
      ? [{ kind: "page" as const, label: t("palette.searchPage", { term: rawText, page: t(`palette.scope.${page.scope}`) }), to: page.to }]
      : [];
    // SN055: the owner of a pasted path leads; an unmanaged file points to the Import Workbench
    const ownerAnswer = path && owner.isSuccess ? owner.data : null;
    const ownerEntry = ownerAnswer
      ? [
          ownerAnswer.state === "managed" && ownerAnswer.href
            ? { kind: "owner" as const, label: t("sn055.owner", { title: ownerAnswer.title }), to: ownerAnswer.href }
            : ownerAnswer.state === "managed" || ownerAnswer.state === "managed-unresolved"
              ? { kind: "owner" as const, label: t("sn055.managedUnresolved"), to: "/storage" }
              : { kind: "owner" as const, label: t("sn055.notManaged"), to: "/workbench" },
        ]
      : [];
    // SN043: matching recurring tasks, each with when it last ran
    const taskEntries =
      tasks.isSuccess && !path
        ? matchingTasks(tasks.data.schedules, text, (jobType) => statusLabel(jobType)).map((task) => {
            const at = lastRunAt(task);
            return {
              kind: "task" as const,
              label: `${statusLabel(task.jobType)} · ${at ? t(lastRunFailed(task) ? "sn043.lastRunFailed" : "sn043.lastRun", { age: formatRecent(at) }) : t("sn043.neverRan")}`,
              to: TASK_TARGET,
            };
          })
        : [];
    // Navigation is never consumed by the bounded media result budget; once you type, at most five
    // pages are offered so library hits come into view (SN046).
    return [...ownerEntry, ...pageEntry, ...releaseEntry, ...(needle ? nav.slice(0, PALETTE_NAV_LIMIT) : nav), ...settings, ...taskEntries, ...media, ...personEntries];
  }, [query, q, library.data, pathname, adult, role, mediaTypes, tasks.data, tasks.isSuccess, owner.data, owner.isSuccess, path, people.data]);
  const activeIndex = Math.min(selected, Math.max(0, results.length - 1));
  const headings = groupHeadings(results.map((result) => result.kind));
  const libraryQuery = paletteSearchesLibrary(parsed);
  const searchedText = release ? release.title : typed.title;
  const searching = libraryQuery && (searchedText !== q || library.isPending);
  const failed = libraryQuery && searchedText === q && library.isError;
  // SN044: the sources that did not answer, beside the results the others gave
  const silentDomains = libraryQuery && searchedText === q && library.isSuccess ? unavailableResourceDomains(library.data.unavailable) : [];

  useEffect(() => {
    if (open) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, listId]);


  if (!open) return null;

  const go = (to: string): void => {
    if (query.trim()) savePaletteRecent(actor, rememberPaletteQuery(loadPaletteRecent(actor), query));
    setOpen(false);
    // A settings target carries a hash for its panel; the history API keeps it intact.
    if (to.includes("#") || to.includes("?")) {
      router.history.push(to);
      // SN053: a chosen setting is outlined for a moment and its first field takes focus
      const hash = to.includes("#") ? to.slice(to.indexOf("#")) : "";
      if (hash) flashTarget(hash, { focus: true });
    } else void navigate({ to });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("palette.title")}
      className="fixed inset-0 z-50 bg-[rgb(5_7_10/0.6)] backdrop-blur-[6px] transition-[background-color] duration-(--dur-quick) ease-(--ease-enter) starting:bg-transparent sm:p-4 sm:pt-[12vh]"
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const targets = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>("input, button")
        ).filter(target => target.tabIndex >= 0 && !target.matches(":disabled") && target.getClientRects().length > 0);
        const first = targets[0];
        const last = targets[targets.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
      onClick={() => setOpen(false)}
    >
      <div
        className="mx-auto flex h-dvh max-w-none flex-col overflow-hidden bg-overlay shadow-e4 transition-[scale] duration-(--dur-base) ease-(--ease-enter) starting:scale-[0.98] sm:block sm:h-auto sm:max-w-xl sm:rounded-sheet"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-rule bg-shell/50 px-4">
          <span className="text-ink-3">
            <UiIcon name="search" />
          </span>
          {parsed.scope && (
            <span className="shrink-0 rounded-control border border-accent/50 bg-accent/10 px-1.5 py-0.5 text-label uppercase tracking-label text-accent">
              {t(`palette.scope.${parsed.scope}`)}
            </span>
          )}
          <input
            aria-label={t("palette.placeholder")}
            maxLength={200}
            // MA066: a search key on the phone keyboard, and no autocorrect on titles
            enterKeyHint="search"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={results.length ? `${listId}-${activeIndex}` : undefined}
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelected((s) => Math.max(0, Math.min(s + 1, results.length - 1)));
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelected((s) => Math.max(s - 1, 0));
              }
              // SN049: Alt+1 … Alt+9 opens the nth result directly
              const pick = quickPickIndex(e);
              if (pick !== null && results[pick]) {
                e.preventDefault();
                go(results[pick].to);
                return;
              }
              if (e.key === "Enter" && results[activeIndex]) {
                // Closing restores focus to the trigger; suppress native activation of that button.
                e.preventDefault();
                // SN038: Ctrl/Cmd+Enter opens the result in a new tab and keeps the palette here.
                if (e.ctrlKey || e.metaKey) window.open(results[activeIndex].to, "_blank", "noopener");
                else go(results[activeIndex].to);
              }
            }}
            placeholder={t("palette.placeholder")}
            className="w-full bg-transparent py-3 text-body text-ink placeholder:text-ink-3 outline-none"
          />
          {Recognition && (
            <button
              type="button"
              aria-pressed={listening}
              aria-label={listening ? t("palette.voiceStop") : t("palette.voice")}
              onClick={listen}
              className={`inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-control ${listening ? "text-accent" : "text-ink-3 hover:text-ink"}`}
            >
              <UiIcon name="mic" />
            </button>
          )}
          <kbd className="hidden shrink-0 rounded-control border border-rule bg-canvas px-1.5 py-0.5 text-meta text-ink-3 sm:inline">{t("commandPalette.esc")}</kbd>
          {/* SN048: on a phone the palette fills the screen and closes with a real button. */}
          <Button variant="ghost" className="shrink-0 sm:hidden" onClick={() => setOpen(false)}>{t("commandPalette.cancel")}</Button>
        </div>
        {searching && <p role="status" className="px-4 py-2 text-sm text-ink-3">{t("palette.searchLoading")}</p>}
        {failed && <div role="alert" className="px-4 py-2 text-sm text-danger">
          <p>{t("palette.searchError")}</p>
          <button type="button" className="min-h-11 underline" onClick={() => void library.refetch()}>{t("palette.retrySearch")}</button>
        </div>}
        {silentDomains.length > 0 && (
          <p role="status" className="flex flex-wrap items-center gap-1.5 px-4 py-2">
            {silentDomains.map((domain) => (
              <StateChip key={domain} tone="warning">{t("palette.domainNoAnswer", { domain: t(`palette.kind.${domain}`) })}</StateChip>
            ))}
          </p>
        )}
        {!query.trim() && recent.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-rule px-4 py-2">
            <span className="text-label uppercase tracking-label text-ink-3">{t("palette.recent")}</span>
            {recent.map((item) => (
              <button
                key={item}
                type="button"
                className="min-h-11 rounded-control border border-rule px-2 text-meta text-ink-2 hover:bg-interactive/50 sm:min-h-0 sm:py-0.5"
                onClick={() => {
                  setQuery(item);
                  setSelected(0);
                  inputRef.current?.focus();
                }}
              >
                {item}
              </button>
            ))}
            <button
              type="button"
              className="ml-auto min-h-11 text-meta text-ink-2 underline sm:min-h-0"
              onClick={() => {
                savePaletteRecent(actor, []);
                setRecent([]);
                inputRef.current?.focus();
              }}
            >
              {t("palette.recentClear")}
            </button>
          </div>
        )}
        <ul id={listId} aria-label={t("palette.title")} className="min-h-0 flex-1 overflow-y-auto py-1 sm:max-h-80 sm:flex-none" role="listbox">
          {results.map((r, i) => (
            <Fragment key={`${r.kind}:${r.to}:${i}`}>
            {/* SN046: one heading per group instead of a label on every row (hidden from the
                accessibility tree: each option still names its kind) */}
            {headings[i] && (
              <li role="presentation" aria-hidden="true" className="px-4 pb-1 pt-2.5 text-label font-medium uppercase tracking-label text-ink-3">
                {t(`palette.group.${headings[i]}`)}
              </li>
            )}
            <li role="presentation">
              {/* SN038: a real link, so middle-click, Ctrl-click and long-press open a new tab */}
              <a
                href={r.to}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                tabIndex={-1}
                onClick={(event) => {
                  if (opensInNewContext(event)) return;
                  event.preventDefault();
                  go(r.to);
                }}
                onMouseEnter={() => setSelected(i)}
                className={`flex min-h-14 w-full items-center justify-between border-l-2 px-4 py-2 text-left text-ui sm:min-h-11 ${
                  i === activeIndex
                    ? "border-accent bg-interactive text-ink"
                    : "border-transparent text-ink-2 hover:bg-interactive/50"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className={i === activeIndex ? "text-accent" : "text-ink-3"}>
                    <UiIcon name={KIND_ICONS[r.kind] ?? "search"} />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate font-medium">
                      {highlightMatch(r.label, parsed.text).map((part, index) =>
                        part.hit ? (
                          <span key={index} className="font-bold text-ink underline decoration-accent/60 underline-offset-2">{part.text}</span>
                        ) : (
                          <span key={index}>{part.text}</span>
                        )
                      )}
                    </span>
                    {"related" in r && r.related.length > 0 && (
                      <span className="block truncate text-meta text-ink-3">
                        {t("palette.relatedLine", { kinds: r.related.map((kind) => t(`palette.kind.${kind}` as "palette.kind.movie").toLowerCase()).join(", ") })}
                      </span>
                    )}
                  </span>
                </span>
                <span className="ml-3 flex shrink-0 items-center gap-2">
                  {/* SN040: what the title is doing, as icon and words */}
                  {"state" in r && r.state && (
                    <span className="inline-flex items-center gap-1 text-meta text-ink-2">
                      <UiIcon name={PALETTE_STATE_ICONS[r.state.kind]} className="text-meta" />
                      {r.state.kind === "downloading"
                        ? r.state.percent === null
                          ? t("palette.state.downloading")
                          : t("palette.state.downloadingPercent", { percent: r.state.percent })
                        : t(`palette.state.${r.state.kind}`)}
                    </span>
                  )}
                  {paletteGroup(r.kind) === "library" ? (
                    <span className="rounded-control border border-rule bg-canvas/60 px-1.5 py-0.5 text-label uppercase tracking-label text-ink-3">
                      {t(`palette.kind.${r.kind as "movie"}`)}
                    </span>
                  ) : (
                    <span className="sr-only">
                      {r.kind === "setting" ? t("palette.kind.setting") : t("palette.navigation")}
                    </span>
                  )}
                  {i < 9 && (
                    <kbd aria-hidden="true" className="hidden w-4 text-center font-sans text-meta text-ink-3 sm:inline">
                      {i + 1}
                    </kbd>
                  )}
                </span>
              </a>
            </li>
            </Fragment>
          ))}
        </ul>
        {results.length === 0 && !searching && !failed && (
          <div className="px-4 py-6 text-center">
            <p role="status" className="text-ui text-ink-3">{t("palette.empty")}</p>
            {/* SN042: a dead end becomes a next step — the lists filtered on the term offer Add */}
            {parsed.scope !== "private" && noResultTargets(parsed.text).length > 0 && (
              <p className="mt-2 text-meta text-ink-2">
                <span>{t("palette.noResultAdd", { term: parsed.text })}</span>{" "}
                {noResultTargets(parsed.text).map((target, index) => (
                  <span key={target.to}>
                    {index > 0 && " · "}
                    <a
                      href={target.to}
                      onClick={(event) => {
                        if (opensInNewContext(event)) return;
                        event.preventDefault();
                        go(target.to);
                      }}
                      className="inline-flex min-h-11 items-center font-medium text-accent hover:underline sm:min-h-0"
                    >
                      {t(`palette.scope.${target.scope}`)}
                    </a>
                  </span>
                ))}
              </p>
            )}
          </div>
        )}
        <div className="flex items-center justify-between border-t border-rule bg-shell/40 px-4 py-2 text-meta text-ink-3">
          <span className="hidden sm:inline">{t("commandPalette.navigateOpen")}</span>
          <span className="sm:hidden">{t("commandPalette.prefixHint")}</span>
          <span className="hidden lg:inline">{t("palette.quickPick")}</span>
          <span>{t("commandPalette.results", { length: results.length })}</span>
        </div>
      </div>
    </div>
  );
}
