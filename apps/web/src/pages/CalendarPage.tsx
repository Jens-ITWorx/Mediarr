import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { initialGridDay, moveInGrid } from "../lib/calendar-grid-nav.js";
import { CalendarEntryPreview } from "../components/CalendarEntryPreview.js";
import { CalendarBookSeriesHandoff } from "../components/CalendarBookSeriesHandoff.js";
import { MilestoneMark } from "../components/MilestoneMark.js";
import { CalendarFeedLinks } from "../components/CalendarFeedLinks.js";
import { useSession } from "../auth.js";
import { formatClockTime, formatDateTime } from "../lib/format.js";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { consumeOneTimeResponse } from "../lib/issued-token.js";
import { t, type MessageKey } from "../i18n/messages.js";
import {
  AGENDA_FUTURE_DEFAULT,
  AGENDA_MAX_DAYS,
  AGENDA_PAST_DEFAULT,
  CALENDAR_DOMAINS,
  CALENDAR_STATUSES,
  CALENDAR_VIEWS,
  addDays,
  buildCalendarQuery,
  entriesInCalendarRange,
  formatDay,
  groupByLocalDay,
  monthGrid,
  rangeFor,
  shiftAnchor,
  splitAtNow,
  todayLocal,
  validateCalendarEntries,
  weekdayLabels,
  type CalendarDomain,
  type CalendarEntry,
  type CalendarResponse,
  type CalendarSearch,
  type CalendarStatus,
  type WeekStart,
} from "../lib/calendar.js";
import { Button, EmptyState, PageHeader, QueryErrorState, SectionLabel, SelectInput, StateChip, TextInput, type StateTone } from "../components/ui/index.js";

/**
 * Calendar (master TODO 061–075): every dated release across domains in month, week, day, agenda
 * and list views. View, anchor date, filters and window live in the URL so they survive reload,
 * Back/Forward and sharing. Dates are local calendar dates; entries with a real instant are
 * bucketed by the viewer's clock, so nothing shifts around midnight.
 */

const DOMAIN_BORDER: Record<CalendarDomain, string> = {
  movie: "border-domain-movie",
  episode: "border-domain-episode",
  comic: "border-domain-comic",
  podcast: "border-domain-podcast",
  audiobook: "border-domain-audiobook",
  book: "border-domain-book",
};
const DOMAIN_BG: Record<CalendarDomain, string> = {
  movie: "bg-domain-movie",
  episode: "bg-domain-episode",
  comic: "bg-domain-comic",
  podcast: "bg-domain-podcast",
  audiobook: "bg-domain-audiobook",
  book: "bg-domain-book",
};
/** A light wash of the domain colour, so a busy week reads by media type at a glance. */
const DOMAIN_TINT: Record<CalendarDomain, string> = {
  movie: "bg-domain-movie/12 hover:bg-domain-movie/20",
  episode: "bg-domain-episode/12 hover:bg-domain-episode/20",
  comic: "bg-domain-comic/12 hover:bg-domain-comic/20",
  podcast: "bg-domain-podcast/12 hover:bg-domain-podcast/20",
  audiobook: "bg-domain-audiobook/12 hover:bg-domain-audiobook/20",
  book: "bg-domain-book/12 hover:bg-domain-book/20",
};
const STATUS_TONE: Record<CalendarStatus, StateTone> = {
  downloaded: "success",
  missing: "wanted",
  unaired: "info",
  unmonitored: "neutral",
};

function domainLabel(d: CalendarDomain): string {
  return t(`calendar.domain.${d}` as MessageKey);
}
function statusLabel(s: CalendarStatus): string {
  return t(`calendar.status.${s}` as MessageKey);
}
function releaseLabel(releaseType: string): string {
  const key = `calendar.release.${releaseType}` as MessageKey;
  const label = t(key) as string | undefined;
  return label ?? releaseType;
}

/** Week start follows the browser locale: Sunday for US-style locales, Monday elsewhere. */
function localeWeekStart(): WeekStart {
  const lang = typeof navigator === "undefined" ? "" : navigator.language;
  return /^(en-(US|CA)|es-US|pt-BR|ja|zh|he|ar)/i.test(lang) ? 0 : 1;
}

/** Typed detail link for an entry, or a plain label when the domain has no detail page yet. */
export function EntryLink({ entry, className, children }: { entry: CalendarEntry; className: string; children: ReactNode }) {
  // The status is part of the accessible name: the grid's status mark is never the only cue.
  const label = `${t("calendar.open", { title: entry.detail ? `${entry.title} — ${entry.detail}` : entry.title })} · ${statusLabel(entry.status)}`;
  const common = { className, title: `${entry.title}${entry.detail ? ` — ${entry.detail}` : ""} · ${releaseLabel(entry.releaseType)} · ${statusLabel(entry.status)}` };
  if (entry.domain === "episode" && entry.parentId)
    return <Link to="/series/$id" params={{ id: entry.parentId }} aria-label={label} {...common}>{children}</Link>;
  if (entry.domain === "movie" && entry.parentId)
    return <Link to="/movie/$id" params={{ id: entry.parentId }} aria-label={label} {...common}>{children}</Link>;
  if (entry.domain === "audiobook")
    return <Link to="/audiobooks/$id" params={{ id: entry.id }} aria-label={label} {...common}>{children}</Link>;
  if (entry.domain === "book")
    return <Link to="/books/$id" params={{ id: entry.id }} aria-label={label} {...common}>{children}</Link>;
  if (entry.domain === "comic" && entry.parentId) return <Link to="/comics/$id" params={{ id: entry.parentId }} aria-label={label} {...common}>{children}</Link>;
  if (entry.domain === "podcast" && entry.parentId)
    return <Link to="/podcasts/$id" params={{ id: entry.parentId }} aria-label={label} {...common}>{children}</Link>;
  // A plain span's aria-label is not reliably announced, so the status is real (visually hidden) text.
  return (
    <span {...common}>
      {children}
      <span className="sr-only"> · {statusLabel(entry.status)}</span>
    </span>
  );
}

/** Status mark: a distinct glyph per status as well as its colour (no colour-only state). */
export const STATUS_MARK: Record<CalendarStatus, { glyph: string; cls: string }> = {
  downloaded: { glyph: "✓", cls: "text-success" },
  missing: { glyph: "!", cls: "text-state-wanted" },
  unaired: { glyph: "◷", cls: "text-info" },
  unmonitored: { glyph: "–", cls: "text-ink-3" },
};

function StatusDot({ status }: { status: CalendarStatus }) {
  const mark = STATUS_MARK[status];
  return (
    <span aria-hidden="true" className={`inline-block w-2.5 shrink-0 text-center text-meta font-bold leading-none ${mark.cls}`}>
      {mark.glyph}
    </span>
  );
}

/** One compact entry chip for grid cells; VI025: hover or a first tap opens a small poster card. */
function EntryChip({ entry }: { entry: CalendarEntry }) {
  return (
    <CalendarEntryPreview
      entry={entry}
      statusText={entry.status === "missing" ? t("mav.calendar.notHereYet") : statusLabel(entry.status)}
      statusTone={STATUS_TONE[entry.status]}
      kindText={`${domainLabel(entry.domain)} · ${releaseLabel(entry.releaseType)}`}
      open={<><EntryLink entry={entry} className="inline-flex min-h-8 items-center rounded-control px-2 text-ui font-medium text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent">{t("vima.calendar.openTitle")}</EntryLink><CalendarBookSeriesHandoff entry={entry} /></>}
    >
    <EntryLink
      entry={entry}
      className={`flex items-center gap-1.5 rounded-control border-l-[3px] ${DOMAIN_BORDER[entry.domain]} ${DOMAIN_TINT[entry.domain]} px-1.5 py-0.5 text-meta leading-tight outline-none transition-colors duration-(--dur-quick) focus-visible:ring-2 focus-visible:ring-accent ${entry.status === "missing" ? "hatched" : ""}`}
    >
      <StatusDot status={entry.status} />
      {/* VI026: what is already in recedes, so the calendar mostly shows what is still coming */}
      <span className={`truncate ${entry.status === "downloaded" ? "text-ink-3" : ""}`}>{entry.title}</span>
      <MilestoneMark milestone={entry.milestone} compact />
    </EntryLink>
    <CalendarBookSeriesHandoff entry={entry} compact />
    </CalendarEntryPreview>
  );
}

/** A full entry row for agenda/day/list views. */
function EntryRow({ entry, showDate }: { entry: CalendarEntry; showDate?: string }) {
  return (
    // VI022: aired but not here yet — hatched, a shape cue beside the status chip, never colour alone
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-l-2 ${DOMAIN_BORDER[entry.domain]} border-b border-b-rule py-2 pl-3 last:border-b-0 sm:flex-nowrap ${entry.status === "missing" ? "hatched" : ""}`}>
      {showDate && <span className="w-24 shrink-0 text-meta text-ink-3">{showDate}</span>}
      <span className="w-20 shrink-0 text-label uppercase tracking-label text-ink-3">{domainLabel(entry.domain)}</span>
      <div className="min-w-0 flex-1">
        <EntryLink entry={entry} className={`block truncate text-ui font-medium outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent rounded-panel ${entry.status === "downloaded" ? "text-ink-3" : ""}`}>
          {entry.title}
        </EntryLink>
        <MilestoneMark milestone={entry.milestone} />
        <p className="truncate text-meta text-ink-3">
          {entry.detail ? `${entry.detail} · ` : ""}
          {releaseLabel(entry.releaseType)}
          {entry.at ? ` · ${formatClockTime(entry.at)}` : ""}
        </p>
        <CalendarBookSeriesHandoff entry={entry} />
      </div>
      <div className="shrink-0">
        <StateChip tone={STATUS_TONE[entry.status]}>
          {entry.status === "missing" ? t("mav.calendar.notHereYet") : statusLabel(entry.status)}
        </StateChip>
      </div>
    </div>
  );
}

/** VI024: a thin line with the current time between what already aired today and what is coming. */
function NowLine() {
  return (
    <div className="flex items-center gap-1.5 py-0.5" aria-label={t("calendar.nowAt", { time: formatClockTime(Date.now()) })} role="separator">
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" />
      <span aria-hidden="true" className="h-px flex-1 bg-danger" />
      <span aria-hidden="true" className="shrink-0 text-label tabular-nums text-danger">{formatClockTime(Date.now())}</span>
    </div>
  );
}

/** Entries of one day; today's are split around the now line. */
function DayEntries({ items, isToday, render }: { items: CalendarEntry[]; isToday: boolean; render: (entry: CalendarEntry) => ReactNode }) {
  const split = isToday ? splitAtNow(items) : null;
  if (!split) return <>{items.map(render)}</>;
  return (
    <>
      {split.before.map(render)}
      <NowLine />
      {split.after.map(render)}
    </>
  );
}

function Skeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="mt-4 animate-pulse space-y-2" aria-busy="true" aria-live="polite">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-9 rounded-panel bg-interactive/50" />
      ))}
    </div>
  );
}

export function calendarQueryOptions(search: CalendarSearch, range: ReturnType<typeof rangeFor>) {
  return {
    queryKey: ["calendar", range.start, range.end, search.domains ?? "", search.status ?? "", search.monitored ?? ""],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const result = await api<CalendarResponse>(buildCalendarQuery(search, range), { signal });
      validateCalendarEntries(result?.entries);
      return result;
    },
  };
}

export function CalendarPage() {
  const navigate = useNavigate();
  const search = useSearch({ from: "/calendar" }) as CalendarSearch;
  const today = todayLocal();
  const weekStart = useMemo(localeWeekStart, []);
  const range = rangeFor(search, today, weekStart);
  const view = range.view;
  const anchor = range.anchor;

  const setSearch = (patch: Partial<CalendarSearch>): void => {
    void navigate({
      to: "/calendar",
      search: (prev: CalendarSearch) => {
        const next: CalendarSearch = { ...prev, ...patch };
        for (const k of Object.keys(next) as (keyof CalendarSearch)[]) if (next[k] === undefined || next[k] === "") delete next[k];
        return next;
      },
      replace: !("view" in patch || "at" in patch),
    });
  };

  const calendar = useQuery(calendarQueryOptions(search, range));
  // FE121: feed links are issued by administrators; only they get the list to revoke one
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";

  const [feedToken, setFeedToken] = useState<{ token: string; id: string; expiresAt: string } | null>(null);
  const createToken = useMutation({
    mutationFn: () =>
      consumeOneTimeResponse(
        () => api<{ token: string; id: string; expiresAt: string }>("/calendar/feed-token", { method: "POST" }),
        setFeedToken
      ),
  });

  const entries = useMemo(() => entriesInCalendarRange(calendar.data?.entries ?? [], {
    start: range.start, end: range.end,
  }), [calendar.data, range.start, range.end]);
  const byDay = useMemo(() => groupByLocalDay(entries), [entries]);
  const counts = useMemo(() => {
    const byDomain = { movie: 0, episode: 0, comic: 0, podcast: 0, audiobook: 0, book: 0 };
    const byStatus = { downloaded: 0, missing: 0, unaired: 0, unmonitored: 0 };
    for (const entry of entries) {
      byDomain[entry.domain]++;
      byStatus[entry.status]++;
    }
    return { byDomain, byStatus };
  }, [entries]);
  const filtersActive = Boolean(search.domains || search.status || search.monitored);
  const activeDomains = new Set<string>(search.domains ? search.domains.split(",") : CALENDAR_DOMAINS);
  const activeStatuses = new Set<string>(search.status ? search.status.split(",") : CALENDAR_STATUSES);

  const toggleIn = (all: readonly string[], active: Set<string>, value: string): string | undefined => {
    const next = new Set(active);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    if (next.size === 0 || next.size === all.length) return undefined;
    return all.filter((v) => next.has(v)).join(",");
  };

  const headerLabel = (() => {
    switch (view) {
      case "month":
        return formatDay(anchor, { month: "long", year: "numeric" });
      case "week":
        return `${formatDay(range.start, { day: "numeric", month: "short" })} – ${formatDay(range.end, { day: "numeric", month: "short", year: "numeric" })}`;
      case "day":
        return formatDay(anchor, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
      default:
        return `${formatDay(range.start, { day: "numeric", month: "short" })} – ${formatDay(range.end, { day: "numeric", month: "short", year: "numeric" })}`;
    }
  })();

  /** Arrow keys move between the view buttons (a radiogroup pattern) and activate on Enter/Space. */
  const onViewKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const idx = CALENDAR_VIEWS.indexOf(view);
    const next = CALENDAR_VIEWS[(idx + (e.key === "ArrowRight" ? 1 : CALENDAR_VIEWS.length - 1)) % CALENDAR_VIEWS.length]!;
    setSearch({ view: next });
    requestAnimationFrame(() => document.getElementById(`calendar-view-${next}`)?.focus());
  };

  const compactEntries = view === "month" || view === "week";

  return (
    <div className="mx-auto min-w-0 max-w-[1600px] px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("nav.section.workflow")}
        title={t("calendar.title")}
        subtitle={t("calendar.subtitle")}
        actions={isAdmin && (
          <Button onClick={() => createToken.mutate()} disabled={createToken.isPending}>
            {t("calendar.feedToken")}
          </Button>
        )}
      />

      {isAdmin && createToken.isError && <p role="alert" className="mt-2 text-ui text-danger">{createToken.error.message || t("settings.error.request")}</p>}
      {isAdmin && feedToken && (
        <div className="mt-4 border-l-4 border-info bg-info/10 px-4 py-3 text-ui">
          <p>{t("calendar.feedToken.hint")}</p>
          <code className="mt-1 block break-all text-meta text-ink-2">{t("calendarPage.feedsCalendarIcsToken", { token: feedToken.token })}</code>
          <p className="mt-2 text-ink-3">{t("calendar.feed.filtersHint")}</p>
          <p className="mt-1 text-ink-3">{t("calendarPage.expires", { value: formatDateTime(feedToken.expiresAt) })}</p>
          <Button className="mt-2" variant="secondary" onClick={() => setFeedToken(null)}>{t("calendarPage.iSavedItHideValue")}</Button>
        </div>
      )}
      {isAdmin && <CalendarFeedLinks />}

      {/* toolbar: navigation + view switcher */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Button variant="secondary" aria-label={t("calendar.nav.previous")} onClick={() => setSearch({ at: shiftAnchor(view, anchor, -1, search) })}>
            ‹
          </Button>
          <Button variant="secondary" onClick={() => setSearch({ at: undefined })} disabled={anchor === today}>
            {t("calendar.nav.today")}
          </Button>
          <Button variant="secondary" aria-label={t("calendar.nav.next")} onClick={() => setSearch({ at: shiftAnchor(view, anchor, 1, search) })}>
            ›
          </Button>
          <h2 className="ml-2 text-body font-semibold" aria-live="polite">
            {headerLabel}
          </h2>
        </div>
        <div role="radiogroup" aria-label={t("calendarPage.view")} className="flex rounded-control border border-rule" onKeyDown={onViewKey}>
          {CALENDAR_VIEWS.map((v) => (
            <button
              key={v}
              id={`calendar-view-${v}`}
              type="button"
              role="radio"
              aria-checked={view === v}
              tabIndex={view === v ? 0 : -1}
              onClick={() => setSearch({ view: v === "month" ? undefined : v })}
              className={`px-3 py-1.5 text-meta outline-none first:rounded-l-control last:rounded-r-control focus-visible:ring-2 focus-visible:ring-accent ${
                view === v ? "bg-interactive font-medium text-ink" : "text-ink-2 hover:text-ink"
              }`}
            >
              {t(`calendar.view.${v}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>

      {/* filters */}
      <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-rule pb-3 text-meta">
        <div className="chip-row-scroll flex max-w-full flex-wrap items-center gap-1.5" role="group" aria-label={t("calendar.filters.domains")}>
          {CALENDAR_DOMAINS.map((d) => {
            const on = activeDomains.has(d);
            // AU-H02: compact the unfiltered, confirmed view only. Applied filters must stay editable.
            if (!filtersActive && on && calendar.isSuccess && counts.byDomain[d] === 0) return null;
            return (
              <button
                key={d}
                type="button"
                aria-pressed={on}
                onClick={() => setSearch({ domains: toggleIn(CALENDAR_DOMAINS, activeDomains, d) })}
                className={`flex items-center gap-1.5 rounded-control border px-2 py-0.5 text-meta outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  on ? "border-rule-strong bg-interactive font-medium text-ink" : "border-rule bg-raised/50 text-ink-3 line-through hover:text-ink"
                }`}
              >
                <span aria-hidden="true" className={`h-2 w-2 rounded-full ${DOMAIN_BG[d]} ${on ? "" : "opacity-30"}`} />
                {domainLabel(d)}
                {calendar.isSuccess && on ? <span className="text-meta text-ink-3">{counts.byDomain[d]}</span> : null}
              </button>
            );
          })}
        </div>
        <div className="chip-row-scroll flex max-w-full flex-wrap items-center gap-1.5" role="group" aria-label={t("calendar.filters.status")}>
          {CALENDAR_STATUSES.map((s) => {
            const on = activeStatuses.has(s);
            return (
              <button
                key={s}
                type="button"
                aria-pressed={on}
                onClick={() => setSearch({ status: toggleIn(CALENDAR_STATUSES, activeStatuses, s) })}
                className={`flex items-center gap-1.5 rounded-control border px-2 py-0.5 text-meta outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  on ? "border-rule-strong bg-interactive font-medium text-ink" : "border-rule bg-raised/50 text-ink-3 line-through hover:text-ink"
                }`}
              >
                <StatusDot status={s} />
                {statusLabel(s)}
              </button>
            );
          })}
        </div>
        <label className="flex items-center gap-2">
          <span className="text-ink-3">{t("calendar.filters.monitored")}</span>
          <SelectInput
            value={search.monitored ?? "all"}
            onChange={(e) => setSearch({ monitored: e.target.value === "all" ? undefined : (e.target.value as "monitored" | "unmonitored") })}
          >
            <option value="all">{t("calendar.filters.monitored.all")}</option>
            <option value="monitored">{t("calendar.filters.monitored.monitored")}</option>
            <option value="unmonitored">{t("calendar.filters.monitored.unmonitored")}</option>
          </SelectInput>
        </label>
        {(view === "agenda" || view === "list") && (
          <div className="flex items-center gap-2" role="group" aria-label={t("calendar.filters.window")}>
            <label className="flex items-center gap-1">
              <TextInput
                type="number"
                min={0}
                max={AGENDA_MAX_DAYS}
                value={search.past ?? AGENDA_PAST_DEFAULT}
                onChange={(e) => setSearch({ past: Math.max(0, Math.min(AGENDA_MAX_DAYS, Number(e.target.value) || 0)) })}
                className="w-20"
                aria-label={t("calendar.filters.window.past")}
              />
              <span className="text-ink-3">{t("calendar.filters.window.past")}</span>
            </label>
            <label className="flex items-center gap-1">
              <TextInput
                type="number"
                min={0}
                max={AGENDA_MAX_DAYS}
                value={search.future ?? AGENDA_FUTURE_DEFAULT}
                onChange={(e) => setSearch({ future: Math.max(0, Math.min(AGENDA_MAX_DAYS, Number(e.target.value) || 0)) })}
                className="w-20"
                aria-label={t("calendar.filters.window.future")}
              />
              <span className="text-ink-3">{t("calendar.filters.window.future")}</span>
            </label>
          </div>
        )}
        {filtersActive && (
          <Button variant="ghost" onClick={() => setSearch({ domains: undefined, status: undefined, monitored: undefined })}>
            {t("calendar.filters.reset")}
          </Button>
        )}
      </div>

      {calendar.isSuccess && (
        <p className="mt-2 text-meta text-ink-3" aria-live="polite">
          {t("calendar.summary", {
            total: entries.length,
            downloaded: counts.byStatus.downloaded,
            missing: counts.byStatus.missing,
            unaired: counts.byStatus.unaired,
          })}
        </p>
      )}
      {calendar.isSuccess && (activeDomains.has("book")) && <p role="status" className={`mt-2 text-meta ${calendar.data.bookAnnouncementsIncomplete ? "text-warning" : "text-ink-3"}`}>{t(calendar.data.bookAnnouncementsIncomplete ? "calendarBookSeries.incomplete" : "calendarBookSeries.scope")}</p>}

      {calendar.isPending ? (
        <Skeleton rows={view === "month" ? 6 : 5} />
      ) : calendar.isError ? (
        <QueryErrorState error={calendar.error} onRetry={() => void calendar.refetch()} code="CALENDAR" />
      ) : entries.length === 0 ? (
        <EmptyState
          title={filtersActive ? t("calendar.empty.filtered") : t("calendar.empty")}
          description={filtersActive ? "" : t("calendar.empty.library")}
          action={
            filtersActive ? (
              <Button variant="secondary" onClick={() => setSearch({ domains: undefined, status: undefined, monitored: undefined })}>
                {t("calendar.empty.action")}
              </Button>
            ) : undefined
          }
        />
      ) : view === "month" ? (
        <>
          <p id="calendar-grid-keys" className="sr-only">{t("vima.calendar.keysHint")}</p>
          <MonthGrid anchor={anchor} today={today} weekStart={weekStart} byDay={byDay} onOpenDay={(d) => setSearch({ view: "day", at: d })} />
          <div className="md:hidden">
            <Agenda byDay={byDay} today={today} />
          </div>
        </>
      ) : view === "week" ? (
        <>
          <p id="calendar-grid-keys" className="sr-only">{t("vima.calendar.keysHint")}</p>
          <WeekGrid start={range.start} today={today} byDay={byDay} onOpenDay={(d) => setSearch({ view: "day", at: d })} />
          <div className="md:hidden">
            <Agenda byDay={byDay} today={today} />
          </div>
        </>
      ) : view === "day" ? (
        <div className="mt-4">
          <DayEntries
            items={byDay.get(anchor) ?? []}
            isToday={anchor === today}
            render={(e) => <EntryRow key={`${e.domain}:${e.id}`} entry={e} />}
          />
        </div>
      ) : view === "agenda" ? (
        <Agenda byDay={byDay} today={today} />
      ) : (
        <ListView entries={entries} />
      )}

      {compactEntries && entries.length > 0 && (
        <div className="mt-4 hidden flex-wrap items-center gap-x-4 gap-y-1 text-meta text-ink-3 md:flex" aria-label={t("calendar.legend")}>
          {CALENDAR_DOMAINS.map((d) => (
            <span key={d} className="flex items-center gap-1.5">
              <span aria-hidden="true" className={`h-2 w-2 rounded-full ${DOMAIN_BG[d]}`} />
              {domainLabel(d)}
            </span>
          ))}
          <span className="ml-2 border-l border-rule pl-4" />
          {CALENDAR_STATUSES.map((s) => (
            <span key={s} className="flex items-center gap-1.5">
              <StatusDot status={s} />
              {statusLabel(s)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const MAX_PER_CELL = 4;

/** MA096: "Saturday 8 November, 3 releases" — the day button names its date and what is on it. */
function dayButtonLabel(date: string, count: number): string {
  const day = formatDay(date, { weekday: "long", day: "numeric", month: "long" });
  const releases =
    count === 0
      ? t("vima.calendar.noReleases")
      : count === 1
        ? t("vima.calendar.oneRelease")
        : t("vima.calendar.releases", { count });
  return `${day}, ${releases}`;
}

/**
 * MA096: one day button takes Tab; arrow keys, Home and End move between days (lib/calendar-grid-nav).
 * The day reached is remembered, so tabbing out and back returns to it.
 */
function useRovingDays(dates: readonly string[], today: string, monthPrefix: string | null) {
  const [remembered, setRemembered] = useState<string | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const activeDay = initialGridDay(dates, remembered, today, monthPrefix);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const from = target.dataset.day;
    if (!from) return;
    const next = moveInGrid(dates.indexOf(from), event.key, dates.length);
    if (next === null) return;
    event.preventDefault();
    const day = dates[next]!;
    setRemembered(day);
    container.current?.querySelector<HTMLElement>(`[data-day="${day}"]`)?.focus();
  };
  return { activeDay, onKeyDown, container, remember: setRemembered };
}

function MonthGrid({
  anchor,
  today,
  weekStart,
  byDay,
  onOpenDay,
}: {
  anchor: string;
  today: string;
  weekStart: WeekStart;
  byDay: Map<string, CalendarEntry[]>;
  onOpenDay: (date: string) => void;
}) {
  const grid = monthGrid(anchor, weekStart);
  const labels = weekdayLabels(weekStart);
  const dates = grid.weeks.flat().map((cell) => cell.date);
  const roving = useRovingDays(dates, today, anchor.slice(0, 7));
  return (
    <div
      ref={roving.container}
      role="grid"
      aria-label={formatDay(anchor, { month: "long", year: "numeric" })}
      aria-describedby="calendar-grid-keys"
      onKeyDown={roving.onKeyDown}
      className="mt-4 hidden overflow-hidden rounded-panel border border-rule md:block"
    >
      <div role="row" className="grid grid-cols-7 border-b border-rule bg-raised">
        {labels.map((l) => (
          <div key={l} role="columnheader" className="px-2 py-1.5 text-label uppercase tracking-label text-ink-3">
            {l}
          </div>
        ))}
      </div>
      {grid.weeks.map((week, wi) => (
        <div key={wi} role="row" className="grid grid-cols-7 border-b border-rule last:border-b-0">
          {week.map(({ date, inMonth }) => {
            const items = byDay.get(date) ?? [];
            const isToday = date === today;
            return (
              <div
                key={date}
                role="gridcell"
                aria-label={`${formatDay(date, { weekday: "long", day: "numeric", month: "long" })}${items.length ? `, ${t("calendar.dayCount", { count: items.length })}` : ""}`}
                className={`min-h-[96px] border-r border-rule p-1.5 last:border-r-0 ${inMonth ? "" : "bg-canvas/60 text-ink-3"} ${isToday ? "bg-accent-muted/40" : ""}`}
              >
                <button
                  type="button"
                  data-day={date}
                  tabIndex={date === roving.activeDay ? 0 : -1}
                  onFocus={() => roving.remember(date)}
                  onClick={() => onOpenDay(date)}
                  className={`mb-1 inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-meta outline-none hover:bg-interactive focus-visible:ring-2 focus-visible:ring-accent ${
                    isToday ? "bg-accent font-semibold text-on-accent" : ""
                  }`}
                  aria-label={dayButtonLabel(date, items.length)}
                  aria-current={isToday ? "date" : undefined}
                >
                  {Number(date.slice(8, 10))}
                </button>
                <div className="space-y-0.5">
                  {items.slice(0, MAX_PER_CELL).map((e) => (
                    <EntryChip key={`${e.domain}:${e.id}`} entry={e} />
                  ))}
                  {items.length > MAX_PER_CELL && (
                    <button type="button" onClick={() => onOpenDay(date)} className="px-1 text-meta text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent rounded-panel">
                      {t("calendar.more", { count: items.length - MAX_PER_CELL })}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function WeekGrid({
  start,
  today,
  byDay,
  onOpenDay,
}: {
  start: string;
  today: string;
  byDay: Map<string, CalendarEntry[]>;
  onOpenDay: (date: string) => void;
}) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const roving = useRovingDays(days, today, null);
  return (
    <div
      ref={roving.container}
      role="grid"
      aria-label={`${formatDay(days[0]!, { day: "numeric", month: "long" })} – ${formatDay(days[6]!, { day: "numeric", month: "long", year: "numeric" })}`}
      aria-describedby="calendar-grid-keys"
      onKeyDown={roving.onKeyDown}
      className="mt-4 hidden grid-cols-7 overflow-hidden rounded-panel border border-rule md:grid"
    >
      {days.map((date) => {
        const items = byDay.get(date) ?? [];
        const isToday = date === today;
        return (
          <div key={date} role="gridcell" className={`min-h-[240px] border-r border-rule p-2 last:border-r-0 ${isToday ? "bg-accent-muted/40" : ""}`}>
            <button
              type="button"
              data-day={date}
              tabIndex={date === roving.activeDay ? 0 : -1}
              onFocus={() => roving.remember(date)}
              onClick={() => onOpenDay(date)}
              aria-label={dayButtonLabel(date, items.length)}
              aria-current={isToday ? "date" : undefined}
              className="mb-2 block w-full rounded-panel text-left outline-none hover:bg-interactive focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span className="block text-label uppercase tracking-label text-ink-3">{formatDay(date, { weekday: "short" })}</span>
              <span className={`text-ui font-semibold ${isToday ? "text-accent" : ""}`}>{formatDay(date, { day: "numeric", month: "short" })}</span>
            </button>
            <div className="space-y-1">
              <DayEntries items={items} isToday={isToday} render={(e) => <EntryChip key={`${e.domain}:${e.id}`} entry={e} />} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Agenda({ byDay, today }: { byDay: Map<string, CalendarEntry[]>; today: string }) {
  return (
    <div className="mt-4">
      {[...byDay.entries()].map(([date, items]) => (
        <section key={date} className="mt-5 first:mt-0">
          <SectionLabel trailing={date === today ? t("calendar.today") : formatDay(date, { weekday: "short" })}>
            {formatDay(date, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
          </SectionLabel>
          {items.map((e) => (
            <EntryRow key={`${e.domain}:${e.id}`} entry={e} />
          ))}
        </section>
      ))}
    </div>
  );
}

function ListView({ entries }: { entries: CalendarEntry[] }) {
  return (
    <div className="mt-4 overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-ui">
        <thead>
          <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
            <th className="py-2 pr-3 font-medium">{t("calendarPage.date")}</th>
            <th className="py-2 pr-3 font-medium">{t("calendarPage.domain")}</th>
            <th className="py-2 pr-3 font-medium">{t("calendarPage.title")}</th>
            <th className="py-2 pr-3 font-medium">{t("calendarPage.release")}</th>
            <th className="py-2 font-medium">{t("calendarPage.status")}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={`${e.domain}:${e.id}`} className="border-b border-rule last:border-b-0">
              <td className="py-2 pr-3 text-meta text-ink-2">{e.at ? formatDateTime(e.at) : formatDay(e.date, { dateStyle: "medium" })}</td>
              <td className="py-2 pr-3">
                <span className="flex items-center gap-1.5">
                  <span aria-hidden="true" className={`h-2 w-2 rounded-full ${DOMAIN_BG[e.domain]}`} />
                  {domainLabel(e.domain)}
                </span>
              </td>
              <td className="max-w-[360px] py-2 pr-3">
                <EntryLink entry={e} className="block truncate font-medium outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent rounded-panel">
                  {e.title}
                </EntryLink>
                {e.detail && <span className="block truncate text-meta text-ink-3">{e.detail}</span>}
                <CalendarBookSeriesHandoff entry={e} />
              </td>
              <td className="py-2 pr-3 text-ink-2">{releaseLabel(e.releaseType)}</td>
              <td className="py-2">
                <StateChip tone={STATUS_TONE[e.status]}>{statusLabel(e.status)}</StateChip>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
