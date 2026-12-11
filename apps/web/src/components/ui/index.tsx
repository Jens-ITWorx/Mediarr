import {
  Children,
  cloneElement,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { t } from "../../i18n/messages.js";
import { SLOW_REFRESH_MS, isBackgroundRefresh } from "../../lib/background-refresh.js";
import { statusLabel } from "../../lib/status-catalog.js";
import { UiIcon } from "../UiIcon.js";
import { ConceptIcon } from "../ConceptIcon.js";
import { Tooltip } from "./Tooltip.js";
import { EmptyIllustration } from "./EmptyIllustration.js";
import { illustrationKindForPath, type IllustrationKind } from "../../lib/empty-illustration.js";
import { coverNumber } from "../../lib/cover-number.js";
import { useArtworkRequest } from "../artwork-request.js";
import { lastWatchedAt, type WatchBadge } from "../../lib/watch-state.js";
import { browserOnline, failureText } from "../../lib/connection.js";
import { samePosterCardProps } from "../../lib/poster-card-props.js";
import { mediaKindIcon } from "../../lib/media-icons.js";
import { FIELD_FLASH_MS, fieldLink, hashTargetsField } from "../../lib/field-deep-link.js";
import { summarizeFileLanguages } from "../../lib/file-languages.js";
import { useSystemBackClose } from "../../lib/system-back.js";
import { POSTER_CARD_SIZES, leanPosterSrc, posterSrcSet } from "../../lib/poster-srcset.js";
import { dataSaver } from "../../lib/data-saver.js";
import { diskSpace } from "../../lib/disk-space.js";
import { formatBytes, formatDate, formatDateTime } from "../../lib/format.js";
import { secretPasteWarning } from "../../lib/secret-paste.js";
import { shareMode, shareWasCancelled, viewLink } from "../../lib/share-link.js";
import { avatarTone, initials } from "../../lib/initials.js";
import { isObserveReason, observeLockTooltip } from "../../lib/observe-lock.js";
import { toast } from "../ToastHost.js";
export { DisclosureSection } from "./DisclosureSection.js";

/** Quiet by design: a library of missing artwork must not become a wall of random colour. */
const FALLBACK_ARTWORK = "bg-interactive text-ink-2";

/** Artwork fades in once decoded instead of popping onto its placeholder. */
function revealImage(event: { currentTarget: HTMLImageElement }) {
  event.currentTarget.dataset.loaded = "";
}

/** Mediarr UI primitives — "Projector & Ledger" visual language. */

export function SectionLabel({
  children,
  trailing,
  as: Heading = "h3",
}: {
  children: ReactNode;
  trailing?: ReactNode;
  as?: "h2" | "h3";
}) {
  return (
    <div className="mb-3 flex items-baseline justify-between border-b border-rule pb-2">
      <Heading className="text-label font-medium uppercase tracking-label text-ink-3">
        {children}
      </Heading>
      {trailing && <span className="text-meta text-ink-3">{trailing}</span>}
    </div>
  );
}

export type StateTone =
  | "downloading"
  | "seeding"
  | "importing"
  | "wanted"
  | "blocked"
  | "success"
  | "warning"
  | "danger"
  | "info"
  | "neutral";

const TONE_CLASS: Record<StateTone, string> = {
  downloading: "text-state-downloading",
  seeding: "text-state-seeding",
  importing: "text-state-importing",
  wanted: "text-state-wanted",
  blocked: "text-state-blocked",
  success: "text-success",
  warning: "text-warning [--color-warning:#8f5800] dark:[--color-warning:inherit]",
  danger: "text-danger",
  info: "text-info",
  neutral: "text-ink-3",
};

/** `● Label`: color is never the only cue. A wire status reads through the status catalog. */
export function StateChip({ tone, children }: { tone: StateTone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex max-w-full items-center gap-1 whitespace-normal break-words rounded-control border border-current/20 bg-raised px-1.5 py-0.5 text-meta leading-3.5 ${TONE_CLASS[tone]}`}
    >
      <span aria-hidden="true">● </span>
      {typeof children === "string" ? statusLabel(children) : children}
    </span>
  );
}

const METER_BG: Record<string, string> = {
  downloading: "bg-state-downloading",
  seeding: "bg-state-seeding",
  warning: "bg-warning",
  success: "bg-success",
  accent: "bg-accent",
};

/** VI097: each meter state also has a shape, so progress never leans on colour alone. */
const METER_ICON: Record<string, string> = {
  downloading: "arrow_downward",
  seeding: "arrow_upward",
  warning: "pause",
  success: "check",
  accent: "inbox",
};

/** Segmented "reel" progress meter — the Mediarr progress signature. */
export function ReelMeter({
  value,
  tone = "downloading",
  segments = 10,
  label,
  valueText,
  stalled = false,
}: {
  /** 0..1 */
  value: number;
  tone?: keyof typeof METER_BG;
  segments?: number;
  label?: string;
  /** MA084: what a screen reader hears, e.g. "45 percent, 3 minutes left"; defaults to the percentage. */
  valueText?: string;
  /** VI009: no progress for a while — striped, muted segments instead of an alarm colour. */
  stalled?: boolean;
}) {
  const clamped = Math.max(0, Math.min(1, value));
  const percent = Math.round(clamped * 100);
  const icon = stalled ? "pause" : METER_ICON[tone];
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={valueText ?? t("mav.progress.percent", { percent })}
      aria-label={label ?? t("uiIndex.progress")}
      className="inline-flex items-center"
    >
      {icon && (
        <UiIcon name={icon} className={`mr-1 text-meta ${stalled ? "text-ink-3" : "text-ink-2"}`} />
      )}
      {/* One continuous bar instead of ten segments: progress moves smoothly, not in 10% steps.
          VI009: a stalled transfer keeps its fill but striped and muted, never an alarm colour. */}
      <span
        className="block h-1.5 overflow-hidden rounded-full bg-interactive"
        style={{ width: `${segments * 10}px` }}
      >
        <span
          className={`block h-full rounded-full ${stalled ? "hatched bg-ink-3/40 text-ink" : METER_BG[tone]} transition-[width] duration-(--dur-base) ease-(--ease-standard)`}
          style={{ width: `${percent}%` }}
        />
      </span>
    </div>
  );
}

/**
 * VI061/FS057/VI069: free space of a disk as a small bar and one line ("1.2 TB free of 4 TB").
 * The bar fills with what is used; a nearly full disk turns the text and fill to warning, and the
 * text always carries the number, so colour is never the only cue. Unknown space renders nothing.
 */
export function DiskSpaceBar({
  freeBytes,
  totalBytes,
}: {
  freeBytes: number | null | undefined;
  totalBytes: number | null | undefined;
}) {
  const space = diskSpace(freeBytes, totalBytes);
  if (!space) return null;
  const text = space.totalBytes
    ? t("ui.diskFreeOf", {
        free: formatBytes(space.freeBytes),
        total: formatBytes(space.totalBytes),
      })
    : t("ui.diskFree", { free: formatBytes(space.freeBytes) });
  return (
    <span
      className={`inline-flex items-center gap-2 text-meta ${space.low ? "text-warning" : "text-ink-3"}`}
    >
      {space.usedFraction !== null && (
        <span
          aria-hidden="true"
          className="block h-1.5 w-16 overflow-hidden rounded-full bg-interactive"
        >
          <span
            className={`block h-full rounded-full ${space.low ? "bg-warning" : "bg-ink-3/60"}`}
            style={{ width: `${Math.round(space.usedFraction * 100)}%` }}
          />
        </span>
      )}
      {space.low && <UiIcon name="warning" className="text-meta" />}
      <span>{text}</span>
    </span>
  );
}

/** VI093: a relative time ("2 hours ago") that shows the exact moment when pointed at. */
export function ExactTime({
  at,
  children,
  className = "",
}: {
  at: string | null | undefined;
  children: ReactNode;
  className?: string;
}) {
  const exact = at && Number.isFinite(Date.parse(at)) ? formatDateTime(at) : undefined;
  return (
    <Tooltip content={exact}>
      <span className={className}>{children}</span>
    </Tooltip>
  );
}

/** Hairline-ruled ledger row: identifier · body · state · metrics. */
export function LedgerRow({
  id,
  children,
  state,
  metrics,
  fill,
}: {
  id?: ReactNode;
  children: ReactNode;
  state?: ReactNode;
  metrics?: ReactNode;
  /** VI013: 0..1 — on a phone the row itself fills with progress instead of a separate bar */
  fill?: number | null | undefined;
}) {
  const filled =
    typeof fill === "number" && Number.isFinite(fill)
      ? Math.round(Math.max(0, Math.min(1, fill)) * 100)
      : null;
  return (
    <div
      style={filled === null ? undefined : ({ "--row-fill": `${filled}%` } as CSSProperties)}
      className={`-mx-1.5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-control border-b border-rule px-1.5 py-2.5 last:border-b-0 hover:bg-interactive/35 sm:flex-nowrap ${filled === null ? "" : "max-sm:bg-[linear-gradient(to_right,var(--color-accent-muted)_var(--row-fill),transparent_var(--row-fill))]"}`}
    >
      {id !== undefined && <span className="w-14 shrink-0 text-xs text-ink-3">{id}</span>}
      <div className="min-w-0 flex-1">{children}</div>
      {state !== undefined && <div className="shrink-0">{state}</div>}
      {metrics !== undefined && (
        <div className="w-full shrink-0 text-left text-xs text-ink-2 [overflow-wrap:anywhere] sm:w-auto sm:text-right">
          {metrics}
        </div>
      )}
    </div>
  );
}

/** Failure surface: diagnostic code + cause + actions. Danger-ruled left edge, never a toast. */
export function DiagnosticBanner({
  code,
  title,
  children,
  actions,
}: {
  code: string;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    // MA117: on a phone the actions sit under the text at full width, so the title never breaks per word.
    <div className="flex flex-wrap items-start gap-x-4 gap-y-3 rounded-r-control border-l-4 border-danger bg-danger/10 px-4 py-3 sm:flex-nowrap sm:items-center">
      <span className="shrink-0 rounded-control border border-danger/30 bg-canvas/60 px-1.5 py-0.5 font-mono text-meta text-ink">
        {code}
      </span>
      {/* announced when it replaces content after a failed load or retry */}
      <div role="alert" className="min-w-0 flex-1 basis-48">
        <h2 className="text-body font-semibold">{title}</h2>
        {children && <p className="mt-0.5 text-ui text-ink-2">{children}</p>}
      </div>
      {actions && (
        <div className="flex w-full shrink-0 flex-col gap-2 sm:w-auto sm:flex-row [&>button]:w-full sm:[&>button]:w-auto">
          {actions}
        </div>
      )}
    </div>
  );
}

/**
 * Inline error state for a failed data query. Renders where the data would have gone, so a failed
 * fetch degrades to a labelled, retryable banner instead of a `data!` dereference crashing the
 * whole route into the router's undesigned default error boundary.
 */
export function QueryErrorState({
  error,
  onRetry,
  code = "LOAD",
}: {
  error: unknown;
  onRetry?: () => void;
  code?: string;
}) {
  // MA013: an offline device, an unreachable server and a lost session each name their own next step.
  const cause = failureText(error);
  return (
    <div className="py-3">
      <DiagnosticBanner
        code={code}
        title={t("common.error")}
        actions={
          onRetry ? (
            <Button variant="secondary" onClick={onRetry}>
              {t("common.retry")}
            </Button>
          ) : undefined
        }
      >
        {cause}
      </DiagnosticBanner>
      {error instanceof Error && error.message && error.message !== cause && <details className="mt-2 text-meta text-ink-3">
        <summary className="cursor-pointer">{t("pageCrash.details")}</summary>
        <pre className="mt-1 whitespace-pre-wrap break-words">{error.message}</pre>
      </details>}
    </div>
  );
}

/** Poster identifier with a deterministic gradient fallback derived from the title. */
export function PosterChip({ title, size = "row" }: { title: string; size?: "row" | "card" }) {
  const dims = size === "row" ? "h-[58px] w-10" : "h-[138px] w-24";
  return (
    <div
      aria-hidden="true"
      className={`${dims} grid shrink-0 place-items-center rounded-panel ring-1 ring-inset ring-white/10 text-meta ${FALLBACK_ARTWORK}`}
    >
      {title.slice(0, 4).toUpperCase()}
    </div>
  );
}

/**
 * VI027: audio and subtitle languages of the present files, under the detail title. For a Dutch
 * or Belgian viewer "are there NL subtitles?" is the first question; this answers it at the top.
 */
export function LanguageChips({
  files,
}: {
  files: readonly { media_info?: string | null; missing_since?: string | null }[];
}) {
  const summary = summarizeFileLanguages(files);
  if (!summary.audio.length && !summary.subtitles.length) return null;
  const chip =
    "inline-flex items-center gap-1 rounded-control border border-rule bg-raised/70 px-1.5 py-0.5 text-meta text-ink-2";
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {summary.audio.length > 0 && (
        <span className={chip}>
          <UiIcon name="volume_up" className="text-meta text-ink-3" />
          {t("mav.lang.audio", {
            list: summary.audio
              .map(({ language, layout }) => (layout ? `${language} ${layout}` : language))
              .join(" · "),
          })}
        </span>
      )}
      {summary.subtitles.length > 0 && (
        <span className={chip}>
          <UiIcon name="subtitles" className="text-meta text-ink-3" />
          {t("mav.lang.subtitles", { list: summary.subtitles.join(", ") })}
        </span>
      )}
    </span>
  );
}

/**
 * 32px poster for a transfer row (VI008): the linked title's artwork, or its media-kind icon when
 * there is no link or no artwork, so a download is recognised by its picture, not its release name.
 */
export function PosterThumb({
  posterUrl,
  resourceRef,
}: {
  posterUrl?: string | null | undefined;
  resourceRef?: string | null | undefined;
}) {
  // a 32 px thumbnail asks for the smallest poster width the server offers
  const artwork = useArtworkRequest(leanPosterSrc(posterUrl));
  const showArt = !!posterUrl && !artwork.failed;
  return (
    <span
      aria-hidden="true"
      className={`grid aspect-[2/3] w-8 shrink-0 place-items-center overflow-hidden rounded-control ring-1 ring-inset ring-white/10 ${FALLBACK_ARTWORK}`}
    >
      {showArt ? (
        <img
          key={artwork.imageKey}
          src={artwork.imageSrc ?? undefined}
          alt=""
          loading="lazy"
          decoding="async"
          onError={artwork.markFailed}
          className="h-full w-full object-cover"
        />
      ) : (
        <UiIcon name={mediaKindIcon(resourceRef)} className="text-ui text-ink-3" />
      )}
    </span>
  );
}

/**
 * Responsive poster grid. Comfortable mode keeps posters substantial; compact mode increases
 * density. Both fill the available media workspace rather than leaving a centered article gutter.
 */
export function PosterGrid({
  children,
  dense = false,
  minCardWidth,
}: {
  children: ReactNode;
  dense?: boolean;
  minCardWidth?: number;
}) {
  // Never fewer than two columns: on a phone a single column shows one title per screen. Half the
  // row minus half the gap is the most a card may ask for.
  // MA054: `--poster-col` is a third of the row on 400-639 px phones (styles.css), so 414 and 430 px
  // phones show three posters across instead of two.
  const min = `min(${dense ? 126 : (minCardWidth ?? 180)}px, var(--poster-col, calc(50% - 0.375rem)))`;
  return (
    // MA094: a list, so a screen reader announces how many titles there are and where you are. The
    // item wrappers draw no box (display: contents); the cards stay the grid's own cells.
    <div
      data-results=""
      role="list"
      className="poster-grid grid gap-3"
      style={{ gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${min}), 1fr))` }}
    >
      {Children.map(children, (child) =>
        child === null || child === undefined || typeof child === "boolean" ? (
          child
        ) : (
          <div role="listitem" className="contents">
            {child}
          </div>
        )
      )}
    </div>
  );
}

/** "Available" is what a library is for. A poster only speaks up when something differs. */
function isExpectedState(state: ReactNode): boolean {
  return (
    isValidElement<{ tone?: StateTone }>(state) &&
    (state.type === StateChip || state.type === IconStateChip) &&
    state.props.tone === "success"
  );
}

/** VI040: a followed title still waiting for its file — the card outline itself says so. */
function isAwaitingFile(state: ReactNode): boolean {
  return (
    isValidElement<{ tone?: StateTone }>(state) &&
    (state.type === StateChip || state.type === IconStateChip) &&
    state.props.tone === "wanted"
  );
}

/**
 * Artwork-first media card. The poster reaches the card edge; the caption is a compact footer.
 * This deliberately avoids the nested padded-card look that wastes space on large media libraries.
 * Memoised on its visible props (MA030), so a live status change repaints one card, not the grid.
 */
export const PosterCard = memo(function PosterCard({
  title,
  subtitle,
  posterUrl,
  state,
  aspect = "poster",
  dimmed = false,
  watch,
  badge,
  badgeIcon,
  spine = false,
  mosaic,
  issueNumber,
}: {
  title: string;
  /** VI047: a comic issue's number; without artwork it is drawn large. "Series #36" titles need none. */
  issueNumber?: string | null;
  subtitle?: string | null;
  posterUrl?: string | null;
  state?: ReactNode;
  /** VI046: "video" is a 16:9 thumbnail for creators and web media. */
  aspect?: "poster" | "square" | "game" | "video";
  /**
   * VI046/VI049: a short neutral label in the artwork's lower right corner (a duration, a platform).
   * Drawn from an attribute, so it never becomes a second copy of caption text.
   */
  badge?: string | null;
  badgeIcon?: string | null;
  /** VI045: a printed book: a shaded spine on the left and a light page edge on the right. */
  spine?: boolean;
  /** Not followed: the artwork recedes, so the grid shows what Mediarr leaves alone without a label. */
  dimmed?: boolean;
  /** FE001: the media server's watch state; null/undefined draws nothing */
  watch?: WatchBadge | null;
  /** FS116: with no poster, two to four artwork URLs drawn as a 2x2 mosaic. */
  mosaic?: readonly string[];
}) {
  // MA022: on a slow or metered connection the smallest poster width is asked for
  const lean = dataSaver();
  const artwork = useArtworkRequest(lean ? leanPosterSrc(posterUrl) : posterUrl);
  const showArt = !!posterUrl && !artwork.failed;
  const awaiting = isAwaitingFile(state);
  const issue = aspect === "poster" ? coverNumber(title, issueNumber) : null;
  return (
    // Off-screen cards skip layout and paint, so a library of thousands scrolls smoothly; `auto`
    // remembers each card's real height once it has been shown.
    <div className="group flex h-full flex-col [contain-intrinsic-size:auto_360px] [content-visibility:auto]">
      {/* MA083: the caption comes first in reading order, so the card's link is named "Title, year,
          state" instead of starting with a status chip; it is still drawn under the artwork. */}
      <div className="order-last min-w-0 px-0.5 pb-1 pt-2">
        <p className="line-clamp-2 break-words hyphens-manual text-ui font-medium leading-tight transition-colors duration-(--dur-quick) group-hover:text-accent">
          {title}
        </p>
        {subtitle && (
          <p className="mt-0.5 truncate text-meta leading-tight text-ink-3">{subtitle}</p>
        )}
      </div>
      <div
        // VI040: a followed title still waiting for its file gets a dashed outline around the artwork.
        className={`relative overflow-hidden rounded-poster bg-interactive shadow-e1 ${dimmed ? "opacity-60 grayscale-[0.7] group-hover:opacity-100 group-hover:grayscale-0" : ""} ${awaiting ? "outline-1 -outline-offset-1 outline-dashed outline-ink-3/70" : ""} ring-1 ring-inset ring-black/12 dark:ring-white/8 transition-[translate,box-shadow] duration-(--dur-quick) ease-(--ease-enter) group-hover:translate-y-(--motion-lift) group-hover:shadow-e3 group-hover:ring-accent/50 group-focus-visible:shadow-e3 ${aspect === "square" ? "aspect-square" : aspect === "game" ? "aspect-[3/4]" : aspect === "video" ? "aspect-video" : "aspect-[2/3]"}`}
      >
        {!posterUrl && mosaic && mosaic.length >= 2 ? (
          <div aria-hidden="true" className="grid h-full w-full grid-cols-2 grid-rows-2 gap-px bg-rule">
            {[0, 1, 2, 3].map((slot) =>
              mosaic[slot] ? (
                <img key={slot} src={mosaic[slot]} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
              ) : (
                <span key={slot} className="bg-interactive" />
              )
            )}
          </div>
        ) : showArt ? (
          <img
            key={artwork.imageKey}
            src={artwork.imageSrc ?? undefined}
            // MA033: the browser picks the width that fits the column and the screen density.
            srcSet={lean ? undefined : posterSrcSet(artwork.imageSrc)}
            sizes={!lean && posterSrcSet(artwork.imageSrc) ? POSTER_CARD_SIZES : undefined}
            alt=""
            loading="lazy"
            decoding="async"
            onError={artwork.markFailed}
            onLoad={revealImage}
            className="h-full w-full object-cover opacity-0 transition-[scale,opacity] duration-(--dur-reveal) ease-(--ease-enter) group-hover:scale-[1.04] data-[loaded]:opacity-100 motion-reduce:group-hover:scale-100"
          />
        ) : (
          <div
            aria-hidden={!artwork.failed}
            // A designed cover instead of a grey tile: the title set in type over a quiet surface, with a
            // spine on the left for print-shaped artwork. Decorative; the caption below names the item.
            className={`relative grid h-full w-full content-center justify-items-center gap-2 bg-[linear-gradient(160deg,var(--color-interactive),var(--color-raised)_70%)] p-4 text-center ${aspect === "poster" ? "before:absolute before:inset-y-0 before:left-0 before:w-1.5 before:bg-accent-muted" : ""}`}
          >
            {/* Drawn by CSS from the attribute, so the cover is not a second copy of the title text. */}
            {issue ? (
              <>
                <span
                  aria-hidden="true"
                  data-cover-number={issue.number}
                  className="text-stat font-bold tabular-nums leading-none text-ink before:content-[attr(data-cover-number)] sm:text-display"
                />
                <span
                  aria-hidden="true"
                  data-cover-title={issue.series}
                  className="line-clamp-2 break-words text-meta text-ink-3 [text-wrap:balance] before:content-[attr(data-cover-title)]"
                />
              </>
            ) : (
              <span
                aria-hidden="true"
                data-cover-title={title}
                className="line-clamp-4 break-words hyphens-manual text-title font-semibold leading-snug text-ink-2 [text-wrap:balance] before:content-[attr(data-cover-title)]"
              />
            )}
            <UiIcon
              name={
                aspect === "square"
                  ? "album"
                  : aspect === "game"
                    ? "sports_esports"
                    : aspect === "video"
                      ? "smart_display"
                      : "image"
              }
              className="text-ink-3/70"
            />
            {artwork.failed && (
              <span role="status" aria-live="polite" className="sr-only">
                {t("artwork.unavailable")}
              </span>
            )}
          </div>
        )}
        {spine && (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 w-2.5 bg-gradient-to-r from-black/40 via-black/15 to-transparent"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-1 right-0 w-0.5 bg-white/35"
            />
          </>
        )}
        {state && !isExpectedState(state) && (
          <div className="absolute left-1.5 top-1.5 drop-shadow-sm backdrop-blur-[2px]">
            {state}
          </div>
        )}
        {watch && <PosterWatchMark watch={watch} />}
        {badge && (
          <span
            aria-hidden="true"
            className="absolute bottom-1.5 right-1.5 inline-flex items-center gap-0.5 rounded-control bg-canvas/85 px-1.5 py-0.5 text-label font-medium tabular-nums text-ink-2 shadow-e1"
          >
            {badgeIcon && <UiIcon name={badgeIcon} className="text-meta" />}
            <span data-badge={badge} className="before:content-[attr(data-badge)]" />
          </span>
        )}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-black/55 to-transparent opacity-0 transition-opacity group-hover:opacity-100"
        />
      </div>
    </div>
  );
}, samePosterCardProps);

/** FE001: a check for a watched title, a thin progress bar for a partly watched series. */
function PosterWatchMark({ watch }: { watch: WatchBadge }) {
  const label = watchLabel(watch);
  return (
    <>
      <span className="sr-only">{label}</span>
      {watch.state === "watched" ? (
        <span
          aria-hidden="true"
          className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-canvas/85 text-success shadow-e1 ring-1 ring-rule"
        >
          <UiIcon name="check" className="text-meta" />
        </span>
      ) : (
        <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1 bg-canvas/70">
          <span
            className="block h-full bg-accent"
            style={{ width: `${Math.round(watch.progress * 100)}%` }}
          />
        </span>
      )}
    </>
  );
}

/** Text for a watch badge, shared by posters and detail chips. */
export function watchLabel(watch: WatchBadge): string {
  if (watch.state === "watched") return t("watch.watched");
  return watch.watched !== null && watch.total !== null
    ? t("watch.partialCount", { watched: watch.watched, total: watch.total })
    : t("watch.partial");
}

/** A state chip with an optional leading icon (FE017 "finished" series). */
export function IconStateChip({
  tone,
  label,
  icon,
}: {
  tone: StateTone;
  label: string;
  icon?: string | undefined;
}) {
  return (
    <StateChip tone={tone}>
      {icon ? (
        <span className="inline-flex items-center gap-0.5">
          <UiIcon name={icon} className="text-meta" />
          {label}
        </span>
      ) : (
        label
      )}
    </StateChip>
  );
}

/** FE001: a detail-page chip for the media server's watch state. */
export function WatchChip({ watch, lastPlayedAt }: { watch: WatchBadge | null; lastPlayedAt?: unknown }) {
  if (!watch) return null;
  // VI035: the server's last play date beside the chip; without one the line is left out
  const last = lastWatchedAt(lastPlayedAt);
  return (
    <>
      <StateChip tone={watch.state === "watched" ? "success" : "neutral"}>
        {watchLabel(watch)}
      </StateChip>
      {last && (
        <span className="inline-flex items-center gap-1 text-meta text-ink-3">
          <UiIcon name="visibility" className="text-meta" />
          {t("watch.lastWatched", { date: formatDate(last) })}
        </span>
      )}
    </>
  );
}

/**
 * Detail-page hero: backdrop, substantial poster, concise metadata and visible primary actions.
 * The wider copy region deliberately mirrors desktop media-management workflows instead of a
 * narrow article layout while retaining a clean stacked mobile fallback.
 */
export function DetailHero({
  title,
  meta,
  overview,
  posterUrl,
  backdropUrl,
  state,
  actions,
  gutter = "wide",
  overviewNote,
}: {
  title: ReactNode;
  meta?: ReactNode;
  overview?: string | null;
  /** A short marker after the overview, such as the language it is written in. */
  overviewNote?: ReactNode;
  posterUrl?: string | null;
  backdropUrl?: string | null;
  state?: ReactNode;
  actions?: ReactNode;
  gutter?: "standard" | "wide";
}) {
  const posterArtwork = useArtworkRequest(posterUrl);
  // MA022: the data saver skips the large backdrop altogether
  const backdropWanted = dataSaver() ? null : backdropUrl;
  const backdropArtwork = useArtworkRequest(backdropWanted);
  const titleText = typeof title === "string" ? title : "";
  const showBackdrop = !!backdropWanted && !backdropArtwork.failed;
  const showPoster = !!posterUrl && !posterArtwork.failed;
  const retryPosterLabel = titleText
    ? t("artwork.retryFor", { title: titleText })
    : t("artwork.retry");
  const retryBackdropLabel = titleText
    ? t("artwork.retryBackgroundFor", { title: titleText })
    : t("artwork.retry");
  return (
    <header
      className={
        gutter === "standard" ? "relative -mx-4 md:-mx-5" : "relative -mx-5 md:-mx-6 2xl:-mx-4"
      }
    >
      {!!backdropWanted && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          {showBackdrop && (
            <img
              key={backdropArtwork.imageKey}
              src={backdropArtwork.imageSrc ?? undefined}
              alt=""
              aria-hidden="true"
              // MA034: intrinsic size and off-thread decoding; the poster below is fetched first
              width={1280}
              height={720}
              decoding="async"
              onError={backdropArtwork.markFailed}
              // Full-strength artwork that fades out through a mask instead of being painted grey.
              // VI101: in the light theme `.hero-backdrop` (styles.css) lightens the artwork so dark text reads on it.
              className="hero-backdrop h-full w-full object-cover object-top opacity-80 transition-opacity duration-(--dur-reveal) ease-(--ease-enter) [mask-composite:intersect] [mask-image:linear-gradient(to_bottom,#000_40%,transparent),linear-gradient(to_right,rgb(0_0_0/0.35),#000_55%)]"
            />
          )}
          {/* Keeps the title and text readable where they sit, without dulling the whole image. */}
          <div className="hero-wash-bottom absolute inset-0 bg-gradient-to-t from-canvas from-5% via-canvas/35 via-45% to-transparent" />
          {/* AU-E04: the text column sits on the left; a stronger wash there keeps grey and italic text readable on bright artwork */}
          <div className="hero-wash-side absolute inset-0 bg-gradient-to-r from-canvas/90 via-canvas/45 via-50% to-transparent" />
          {backdropArtwork.failed && (
            <div className="pointer-events-auto absolute right-3 top-3 z-10 flex items-center gap-2 rounded-control bg-canvas/95 px-2 py-1 text-label uppercase text-ink shadow-sm">
              <span role="status" aria-live="polite">
                {t("artwork.backgroundUnavailable")}
              </span>
              <button
                type="button"
                aria-label={retryBackdropLabel}
                onClick={backdropArtwork.retry}
                className="min-h-6 rounded-control px-1 font-semibold outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t("common.retry")}
              </button>
            </div>
          )}
        </div>
      )}
      <div
        className={
          gutter === "standard"
            ? "relative flex flex-wrap items-end gap-5 px-4 pb-5 pt-6 md:px-5 lg:gap-6"
            : "relative flex flex-wrap items-end gap-5 px-5 pb-5 pt-6 md:px-6 lg:gap-6"
        }
      >
        <div className="relative aspect-[2/3] w-32 shrink-0 overflow-hidden rounded-poster bg-interactive shadow-e4 ring-1 ring-inset ring-black/12 dark:ring-white/10 sm:w-40 lg:w-52 2xl:w-56">
          {showPoster ? (
            <img
              key={posterArtwork.imageKey}
              src={posterArtwork.imageSrc ?? undefined}
              alt=""
              // MA034: the hero poster is the page's largest image; it loads first and decodes off-thread
              width={500}
              height={750}
              decoding="async"
              fetchPriority="high"
              onError={posterArtwork.markFailed}
              onLoad={revealImage}
              className="h-full w-full object-cover opacity-0 transition-opacity duration-(--dur-reveal) ease-(--ease-enter) data-[loaded]:opacity-100"
            />
          ) : (
            <div
              aria-hidden={!posterArtwork.failed}
              className={`grid h-full w-full content-center justify-items-center gap-1 p-3 text-center text-ui font-medium ${FALLBACK_ARTWORK}`}
            >
              <UiIcon name="image" className="text-ink-3" />
              {posterArtwork.failed && (
                <span role="status" aria-live="polite" className="sr-only">
                  {t("artwork.unavailable")}
                </span>
              )}
            </div>
          )}
          {posterArtwork.failed && (
            <button
              type="button"
              aria-label={retryPosterLabel}
              onClick={posterArtwork.retry}
              className="absolute bottom-1 left-1/2 z-10 min-h-7 -translate-x-1/2 rounded-control bg-canvas/95 px-2 text-meta font-semibold text-ink shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t("common.retry")}
            </button>
          )}
        </div>
        <div className="min-w-[min(100%,20rem)] flex-1">
          <h1 className="font-display text-display font-semibold tracking-tight [font-variant-numeric:proportional-nums] [text-wrap:balance]">
            {title}
          </h1>
          {meta && <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">{meta}</div>}
          {state && <div className="mt-2.5">{state}</div>}
          {overview && (
            <p className="mt-3 max-w-4xl text-ui leading-relaxed text-ink-2 line-clamp-4">
              {overview}
            </p>
          )}
          {overview && overviewNote ? (
            <p className="mt-1 text-meta text-ink-3">{overviewNote}</p>
          ) : null}
        </div>
        {/* MA079: a title is passed on to a housemate in two taps */}
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5 frosted relative rounded-panel bg-overlay/65 [--frost-solid:var(--color-overlay)] p-2 shadow-e2">
          {actions}
          <ShareViewButton share name={titleText} />
        </div>
      </div>
      <div className="relative mx-5 border-b border-rule-strong md:mx-6" />
    </header>
  );
}

const BUTTON_STYLES = {
  // Primary: brass with a light top edge and a soft glow; it darkens when pressed.
  primary:
    "bg-accent font-semibold text-on-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.35),0_1px_0_rgb(0_0_0/0.4),0_6px_16px_-6px_color-mix(in_oklab,var(--color-accent)_50%,transparent)] hover:bg-accent-hover active:bg-accent-pressed",
  secondary: "border border-rule-strong bg-raised text-ink shadow-e1 hover:bg-interactive",
  ghost: "text-ink-2 hover:bg-interactive hover:text-ink",
  danger: "border border-danger text-danger hover:bg-danger/10",
} as const;
/** Variants, not a prop check, so a button disabled by its fieldset reads as disabled too. */
const NEUTRAL_WHEN_DISABLED =
  "disabled:cursor-not-allowed disabled:shadow-none aria-disabled:shadow-none disabled:border disabled:border-rule disabled:bg-transparent disabled:font-normal disabled:text-ink-3 disabled:hover:bg-transparent disabled:hover:text-ink-3 disabled:hover:brightness-100 aria-disabled:cursor-not-allowed aria-disabled:border aria-disabled:border-rule aria-disabled:bg-transparent aria-disabled:font-normal aria-disabled:text-ink-3 aria-disabled:hover:bg-transparent aria-disabled:hover:text-ink-3 aria-disabled:hover:brightness-100";
const OWN_DISPLAY = /(^|\s)(block|flex|grid|hidden|inline|inline-block)(\s|$)/;

function buttonContent(children: ReactNode) {
  const parts = Children.toArray(children);
  const isIcon = (child: ReactNode) =>
    isValidElement(child) && (child.type === UiIcon || child.type === ConceptIcon);
  const isHidden = (child: ReactNode) =>
    isValidElement<{ className?: string }>(child) &&
    Boolean(child.props.className?.includes("sr-only"));
  return {
    hasIcon: parts.some(isIcon),
    iconOnly: parts.length > 0 && parts.every((child) => isIcon(child) || isHidden(child)),
    onlyIcons: parts.length > 0 && parts.every(isIcon),
  };
}

/**
 * Four variants, with at most one primary per view. Disabled always reads as neutral, whatever the
 * variant, so an unavailable action never looks like the most important one. Its title says why,
 * and opens a tooltip because a native title reaches neither the keyboard nor touch.
 */
function subscribeOnline(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

/**
 * MA014: a primary or danger button that opts in with `blockOffline` reads as unavailable while the
 * device is offline and says why. It is opt-in: most flows answer an offline attempt with their own
 * explanation ("Go online…"), which tells more than a greyed-out button.
 */
export function offlineBlocksButton(
  variant: keyof typeof BUTTON_STYLES,
  online: boolean,
  blockOffline = false
): boolean {
  return !online && blockOffline && (variant === "primary" || variant === "danger");
}

export function Button({
  variant = "secondary",
  children,
  type = "button",
  className = "",
  disabled: disabledProp,
  onClick,
  focusableWhenDisabled = false,
  blockOffline = false,
  title: titleProp,
  ...props
}: Omit<ComponentProps<"button">, "type"> & {
  variant?: keyof typeof BUTTON_STYLES;
  type?: "button" | "submit";
  /** Keep an action's keyboard return target while a temporary authority read denies activation. */
  focusableWhenDisabled?: boolean;
  /** MA014: disable this primary or danger action while offline (opt-in). */
  blockOffline?: boolean;
}) {
  const pendingClick = useRef(false),
    mounted = useRef(true);
  const [clickBusy, setClickBusy] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const online = useSyncExternalStore(subscribeOnline, browserOnline, () => true);
  const offlineBlocked = offlineBlocksButton(variant, online, blockOffline) && !disabledProp;
  const disabled = disabledProp || offlineBlocked || clickBusy;
  const unavailable =
    Boolean(disabled) || props["aria-disabled"] === true || props["aria-disabled"] === "true";
  // VI122: an action Observe blocks always shows the same lock and says where the mode is governed
  const observeLocked = unavailable && !offlineBlocked && isObserveReason(titleProp);
  const title = offlineBlocked
    ? t("mav.offline.action")
    : observeLocked
      ? observeLockTooltip(titleProp, t("vi122.observe.where"))
      : titleProp;
  const { hasIcon, iconOnly, onlyIcons } = buttonContent(children);
  // Wrapping text must stay able to break, so a left-aligned or wrapping label is not a flex item.
  const layout =
    OWN_DISPLAY.test(className) || /text-left|whitespace-normal/.test(className)
      ? ""
      : "inline-flex items-center justify-center gap-1.5";
  return (
    <Tooltip content={title}>
      <button
        type={type}
        className={`${layout} max-w-full min-h-11 rounded-control px-3 py-2 text-ui transition-[box-shadow,scale] duration-(--dur-quick) ease-(--ease-standard) enabled:active:scale-(--motion-press) focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-info md:min-h-8 md:py-1.5 ${BUTTON_STYLES[variant]} ${NEUTRAL_WHEN_DISABLED} ${className}`}
        {...props}
        aria-busy={clickBusy || props["aria-busy"]}
        aria-label={props["aria-label"] ?? (onlyIcons ? title : undefined)}
        disabled={disabled && !focusableWhenDisabled}
        aria-disabled={disabled && focusableWhenDisabled ? true : props["aria-disabled"]}
        onClick={
          disabled && focusableWhenDisabled
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
              }
            : (event) => {
                if (pendingClick.current) {
                  event.preventDefault();
                  return;
                }
                const result: unknown = onClick?.(event);
                if (result && typeof (result as PromiseLike<unknown>).then === "function") {
                  pendingClick.current = true;
                  setClickBusy(true);
                  const settled = () => {
                    pendingClick.current = false;
                    if (mounted.current) setClickBusy(false);
                  };
                  void Promise.resolve(result).then(settled, () => {
                    settled();
                    toast({ title: t("mutationIntent.unknown"), tone: "danger" });
                  });
                }
              }
        }
      >
        {unavailable && title && !iconOnly && (!hasIcon || observeLocked) && <UiIcon name="lock" />}
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * Secondary actions behind one button, so a row or hero shows only what is used most.
 * Children stay mounted while closed because each action owns its dialog and in-progress state; the
 * panel stays open underneath such a dialog, which would otherwise be hidden along with it.
 */
/** A link inside an `ActionMenu`, styled like the menu's buttons. */
export const MENU_LINK =
  "flex min-h-11 w-full items-center rounded-control px-3 py-2 text-left text-meta text-ink-2 hover:bg-interactive hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent md:min-h-8 md:py-1.5";

export function ActionMenu({
  label,
  accessibleLabel,
  closeOnSelect = false,
  onOpen,
  children,
}: {
  label?: string;
  accessibleLabel?: string;
  /** For actions that work in place: never set it when an action opens its dialog asynchronously. */
  closeOnSelect?: boolean;
  /** Allows heavy action content to mount on first use while retaining pending work afterwards. */
  onOpen?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // MA058: on a phone the menu is a sheet; the back gesture closes it before leaving the page.
  useSystemBackClose(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const modalOpen = () => document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
    const onPointerDown = (event: PointerEvent) => {
      if (!modalOpen() && !rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || modalOpen()) return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    // Once a dialog started from this menu closes, the menu has done its job. Its button takes over
    // the focus the dialog just returned, because the action's own button is about to be hidden.
    let modalSeen = modalOpen();
    const observer = new MutationObserver(() => {
      const present = modalOpen();
      if (modalSeen && !present && rootRef.current?.contains(document.activeElement)) {
        setOpen(false);
        triggerRef.current?.focus();
      }
      modalSeen = present;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);
  return (
    <div ref={rootRef} className={`relative ${open ? "z-50" : ""}`}>
      <Button
        ref={triggerRef}
        aria-expanded={open}
        aria-label={accessibleLabel ?? label ?? t("ux.moreActions")}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen((value) => !value);
        }}
      >
        {label ?? t("ux.more")} <span aria-hidden="true">▾</span>
      </Button>
      <div
        onClick={(event) => {
          if (closeOnSelect && (event.target as Element).closest("button")) {
            setOpen(false);
            triggerRef.current?.focus();
          }
        }}
        // MA116: on a phone the menu is a sheet along the bottom edge, a readable list of full labels.
        className={`${open ? "grid" : "hidden"} absolute right-0 top-full z-50 mt-1 w-64 max-w-[calc(100vw-2rem)] origin-top-right gap-1 rounded-panel bg-overlay p-1.5 shadow-e3 transition-[scale,translate] duration-(--dur-quick) ease-(--ease-enter) starting:-translate-y-(--motion-nudge) starting:scale-[0.96] max-sm:fixed max-sm:inset-x-2 max-sm:bottom-2 max-sm:top-auto max-sm:mt-0 max-sm:max-h-[70dvh] max-sm:w-auto max-sm:max-w-none max-sm:origin-bottom max-sm:overflow-y-auto max-sm:rounded-sheet max-sm:p-2 max-sm:shadow-e4 max-sm:starting:translate-y-(--motion-nudge) [&>button]:w-full [&>button]:justify-start [&>button]:text-left`}
      >
        {children}
      </div>
    </div>
  );
}

/** A labelled group inside an ActionMenu (MA116), e.g. Edit and Danger on a detail page. */
export function ActionMenuSection({
  label,
  danger = false,
  children,
}: {
  label: string;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={`grid gap-1 [&>button]:w-full [&>button]:justify-start [&>button]:text-left ${danger ? "mt-1 border-t border-danger/30 pt-1" : ""}`}
    >
      <p
        aria-hidden="true"
        className={`px-2 pt-1 text-label uppercase tracking-label ${danger ? "text-danger" : "text-ink-3"}`}
      >
        {label}
      </p>
      {children}
    </div>
  );
}

const INTRO_SEEN_KEY = "mediarr.intro.seen";

function readSeenIntros(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(INTRO_SEEN_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * MA065: on a phone the page explanation is one line with "Read more"; it starts open on the first
 * visit and folded on every later one. Wider screens always show it in full.
 */
function PageIntro({ title, text }: { title: string; text: string }) {
  const [collapsed, setCollapsed] = useState(() => readSeenIntros().includes(title));
  useEffect(() => {
    const seen = readSeenIntros();
    if (seen.includes(title)) return;
    try {
      localStorage.setItem(INTRO_SEEN_KEY, JSON.stringify([...seen, title].slice(-100)));
    } catch {
      /* private mode: the intro simply stays open */
    }
  }, [title]);
  return (
    <div className="mt-1 max-w-3xl">
      <p className={`text-ui text-ink-2 ${collapsed ? "max-sm:line-clamp-1" : ""}`}>{text}</p>
      <Button
        variant="ghost"
        aria-expanded={!collapsed}
        className="-ml-3 px-3 py-0.5 text-meta sm:hidden"
        onClick={() => setCollapsed((value) => !value)}
      >
        {collapsed ? t("mav.intro.more") : t("mav.intro.less")}
      </Button>
    </div>
  );
}

const noSubscription = () => () => undefined;

/**
 * MA111: a small spinning icon beside the page title while data already on screen refreshes slowly.
 * Works without a query client (static renders) and stays still under reduced motion.
 */
export function BackgroundRefreshIndicator() {
  const client = useContext(QueryClientContext);
  const refreshing = useSyncExternalStore(
    client ? (listener) => client.getQueryCache().subscribe(listener) : noSubscription,
    () => (client ? client.isFetching({ predicate: (query) => isBackgroundRefresh(query.state) }) > 0 : false),
    () => false
  );
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!refreshing) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), SLOW_REFRESH_MS);
    return () => window.clearTimeout(timer);
  }, [refreshing]);
  if (!slow) return null;
  return (
    <span role="img" aria-label={t("ux.refreshing")} className="inline-flex text-ink-3">
      <UiIcon name="progress_activity" className="text-meta motion-safe:animate-spin" />
    </span>
  );
}

/** Consistent page heading with an optional operational action. */
export function PageHeader({
  eyebrow,
  title,
  subtitle,
  actions,
  displayTitle = false,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  /** VI095: only the Home headline shares the media hero display face. */
  displayTitle?: boolean;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3 border-b border-rule py-4">
      <div className="min-w-0">
        {eyebrow ? (
          <p className="mb-1 text-label uppercase tracking-label text-accent">{eyebrow}</p>
        ) : null}
        <div className="flex items-center gap-1">
          <h1 className={`text-heading font-semibold leading-7 tracking-tight md:text-heading md:leading-8 ${displayTitle ? "font-display" : ""}`}>
            {title}
          </h1>
          <ShareViewButton />
          <BackgroundRefreshIndicator />
        </div>
        {subtitle ? <PageIntro title={title} text={subtitle} /> : null}
      </div>
      {actions ? <div className="min-w-0 max-w-full">{actions}</div> : null}
    </header>
  );
}

/**
 * SN064, MA079: copy the address of this view (tab, filters and sort included) or, with `share` on
 * a device that has one, open the system share sheet. Confirms with a short toast.
 */
export function ShareViewButton({ share = false, name }: { share?: boolean; name?: string }) {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const mode = shareMode(nav, share);
  if (mode === "none") return null;
  const label = mode === "share" ? t("shareView.share") : t("shareView.copy");
  return (
    <Button
      variant="ghost"
      aria-label={label}
      className="shrink-0 px-2 text-ink-3 hover:text-ink"
      onClick={async () => {
        const url = viewLink(window.location);
        try {
          if (mode === "share") {
            await navigator.share({ url, ...(name ? { title: name } : {}) });
            return;
          }
          await navigator.clipboard.writeText(url);
          toast({ title: t("shareView.copied") });
        } catch (error) {
          if (!shareWasCancelled(error)) toast({ title: t("shareView.failed"), tone: "danger" });
        }
      }}
    >
      <UiIcon name={mode === "share" ? "share" : "link"} />
    </Button>
  );
}

/** SN104: a person's round initial in their own fixed colour; decorative next to their name. */
export function Avatar({ name, size = "sm" }: { name: string; size?: "sm" | "md" }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-grid shrink-0 place-items-center rounded-full border-2 bg-raised font-semibold text-ink leading-none ${size === "md" ? "h-8 w-8 text-meta" : "h-6 w-6 text-label"} ${avatarTone(name)}`}
    >
      {initials(name)}
    </span>
  );
}

/** A ruled settings surface. Titles remain outside the editable content region. */
export function Panel({
  title,
  description,
  id,
  children,
}: {
  title?: string;
  description?: string;
  id?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="overflow-clip rounded-panel border border-rule bg-raised">
      {title || description ? (
        <header className="border-b border-rule bg-shell/35 px-4 py-3">
          {title ? <h2 className="text-ui font-semibold">{title}</h2> : null}
          {description ? <p className="mt-0.5 text-meta text-ink-3">{description}</p> : null}
        </header>
      ) : null}
      <div className="p-4">{children}</div>
    </section>
  );
}

/**
 * VI073: destructive settings live at the bottom of a page in one red-edged frame headed
 * "Danger zone", separate from ordinary options. Text stays ink so it keeps its contrast.
 */
export function DangerZone({ children, description }: { children: ReactNode; description?: string }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="mt-2 rounded-panel border-2 border-danger/70 p-4" data-danger-zone="">
      <h3 id={headingId} className="flex items-center gap-1.5 text-ui font-semibold text-ink">
        <UiIcon name="warning" className="text-danger" />
        {t("vi073.dangerZone")}
      </h3>
      {description ? <p className="mt-0.5 text-meta text-ink-2">{description}</p> : null}
      <div className="mt-3 space-y-4">{children}</div>
    </section>
  );
}

/**
 * ST013: the "copy link to this field" control and the arrival highlight. The control appears on
 * hover or keyboard focus; arriving with the field's id as the fragment scrolls to it and
 * highlights it briefly.
 */
function useFieldDeepLink(enabled: boolean, fieldId: string) {
  const [flash, setFlash] = useState(false);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arrive = () => {
      if (!hashTargetsField(window.location.hash, fieldId)) return;
      const element = document.getElementById(fieldId);
      if (!element) return;
      element.scrollIntoView({ block: "center" });
      element.focus({ preventScroll: true });
      setFlash(true);
      clearTimeout(timer);
      timer = setTimeout(() => setFlash(false), FIELD_FLASH_MS);
    };
    arrive();
    window.addEventListener("hashchange", arrive);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("hashchange", arrive);
    };
  }, [enabled, fieldId]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(fieldLink(window.location, fieldId));
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
  };
  return { flash, copied, copy };
}

export function FormField({
  label,
  htmlFor,
  hint,
  error,
  children,
  deepLink = false,
}: {
  label: string;
  htmlFor: string;
  hint?: string | undefined;
  /** ST010: a check that failed when the field was left; shown under the field and announced */
  error?: string | null | undefined;
  children: ReactElement<{ "aria-describedby"?: string | undefined; "aria-invalid"?: boolean | undefined }>;
  /** ST013: offer "copy link to this field" and highlight the field when a link points at it */
  deepLink?: boolean;
}) {
  const link = useFieldDeepLink(deepLink, htmlFor);
  const hintId = `${htmlFor}-hint`;
  const errorId = `${htmlFor}-error`;
  const described = [children.props["aria-describedby"], error ? errorId : null, hint ? hintId : null].filter(Boolean).join(" ");
  const control =
    hint || error
      ? cloneElement(children, {
          "aria-describedby": described || undefined,
          ...(error ? { "aria-invalid": true } : {}),
        })
      : children;
  return (
    <div
      className={`group min-w-0 rounded-control transition-shadow duration-(--dur-quick) ${
        link.flash ? "ring-2 ring-info ring-offset-2 ring-offset-canvas" : ""
      }`}
    >
      {deepLink ? (
        <div className="mb-1.5 flex items-center gap-1">
          <label htmlFor={htmlFor} className="block text-ui font-medium text-ink-2">
            {label}
          </label>
          <Button
            variant="ghost"
            aria-label={t("st013.copyLink", { label })}
            onClick={() => void link.copy()}
            className="min-h-6 px-1 py-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 md:min-h-6 md:py-0"
          >
            <UiIcon name="link" className="text-meta" />
          </Button>
          <span role="status" className="text-meta text-ink-3">
            {link.copied === "copied" ? t("st013.copied") : link.copied === "failed" ? t("st013.copyFailed") : ""}
          </span>
        </div>
      ) : (
        <label htmlFor={htmlFor} className="mb-1.5 block text-ui font-medium text-ink-2">
          {label}
        </label>
      )}
      {control}
      {error ? (
        <p id={errorId} role="alert" className="mt-1.5 text-meta leading-relaxed text-danger">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={hintId} className="mt-1.5 text-meta leading-relaxed text-ink-3">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

const CONTROL_CLASS =
  "min-h-11 rounded-control border border-rule-strong bg-deep px-3 py-2 text-ui text-ink placeholder:text-ink-3 focus-visible:border-info focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-info disabled:cursor-not-allowed disabled:opacity-60 md:min-h-8 md:py-1.5";

/** Full width by default; a caller's own width class would otherwise lose on stylesheet order. */
const controlWidth = (className: string) => (/(^|\s)w-/.test(className) ? "" : "w-full");

/**
 * MA066/MA067: the phone keyboard fits the field. A search field gets a search key and no
 * autocorrect or capitals (titles and release names are not prose); a number field gets the number
 * pad, with a decimal key only when the step allows fractions. Props a caller passes always win.
 */
export function inputKeyboardDefaults(
  type: string | undefined,
  step: string | number | undefined
): Partial<ComponentProps<"input">> {
  if (type === "search")
    return {
      enterKeyHint: "search",
      autoCorrect: "off",
      autoCapitalize: "none",
      spellCheck: false,
    };
  if (type === "number") {
    const fractional =
      step !== undefined && step !== "any" ? !Number.isInteger(Number(step)) : step === "any";
    return { inputMode: fractional ? "decimal" : "numeric" };
  }
  return {};
}

/** Native props (including React 19 refs) pass through unchanged for every input kind. */
function NativeInput(props: ComponentProps<"input">) {
  return <input {...props} />;
}

export function ChoiceInput({ className = "", ...props }: Omit<ComponentProps<"input">, "type"> & { type: "checkbox" | "radio" }) {
  return <NativeInput className={`shrink-0 accent-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info ${className}`} {...props} />;
}

export function FileInput({ className = "", ...props }: Omit<ComponentProps<"input">, "type">) {
  return <NativeInput type="file" className={`min-h-11 w-full min-w-0 text-ui ${className}`} {...props} />;
}

export function TextInput({ className = "", ...props }: ComponentProps<"input">) {
  return (
    <NativeInput
      className={`${CONTROL_CLASS} ${controlWidth(className)} ${className}`}
      {...inputKeyboardDefaults(props.type, props.step)}
      {...props}
    />
  );
}

/**
 * ST011: a password or key field with a show/hide button and a check on paste for the usual copy
 * mistakes (stray spaces, a line break). The value itself is never altered.
 */
export function SecretInput({
  className = "",
  onPaste,
  ...props
}: Omit<ComponentProps<"input">, "type">) {
  const [shown, setShown] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  return (
    <span className={`flex flex-col gap-1 ${/(^|\s)w-/.test(className) ? "" : "w-full"}`}>
      <span className="flex items-center gap-1">
        <TextInput
          {...props}
          type={shown ? "text" : "password"}
          className={`min-w-0 flex-1 ${className.replace(/(^|\s)w-\S+/g, " ")}`}
          onPaste={(event) => {
            setWarning(secretPasteWarning(event.clipboardData.getData("text")));
            onPaste?.(event);
          }}
        />
        <Button
          variant="ghost"
          aria-pressed={shown}
          aria-label={shown ? t("secretInput.hide") : t("secretInput.show")}
          onClick={() => setShown((value) => !value)}
          disabled={props.disabled}
        >
          <UiIcon name={shown ? "visibility_off" : "visibility"} className="text-ui" />
        </Button>
      </span>
      {warning && (
        <span role="status" className="text-meta text-warning">
          {warning}
        </span>
      )}
    </span>
  );
}

export function SelectInput({ className = "", children, ...props }: ComponentProps<"select">) {
  return (
    <select className={`${CONTROL_CLASS} ${controlWidth(className)} ${className}`} {...props}>
      {children}
    </select>
  );
}

export function Toggle({
  id,
  label,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label
      htmlFor={id}
      className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-ui text-ink-2 has-[:disabled]:cursor-not-allowed has-[:disabled]:text-ink-3 md:min-h-0"
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="peer sr-only"
      />
      <span className="relative h-5 w-9 rounded-full border border-rule-strong bg-interactive transition-colors after:absolute after:left-0.5 after:top-0.5 after:h-3.5 after:w-3.5 after:rounded-full after:bg-ink-3 after:transition-transform peer-disabled:opacity-50 peer-checked:border-accent peer-checked:bg-accent-muted peer-checked:after:translate-x-4 peer-checked:after:bg-accent peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-info" />
      {label}
    </label>
  );
}

/** Breadcrumb for deep pages (master TODO 171): section → parent → current, keyboard-reachable. */
export function Breadcrumb({
  items,
}: {
  /** SN061: `siblings` sits beside a segment (a menu of the other seasons, albums or titles) */
  items: { label: ReactNode; to?: string; href?: string; siblings?: ReactNode }[];
}) {
  return (
    <nav aria-label={t("uiIndex.breadcrumb")} className="pt-5 text-meta text-ink-3">
      <ol className="flex flex-wrap items-center gap-1">
        {items.map((item, i) => (
          <li key={i} className="flex items-center gap-1">
            {i > 0 && (
              <span aria-hidden="true" className="px-0.5">
                ›
              </span>
            )}
            {item.href ? (
              <a
                href={item.href}
                className="inline-flex min-h-11 items-center rounded-control outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent md:min-h-0"
              >
                {item.label}
              </a>
            ) : (
              <span
                className={i === items.length - 1 ? "text-ink-2" : ""}
                aria-current={i === items.length - 1 ? "page" : undefined}
              >
                {item.label}
              </span>
            )}
            {item.siblings}
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** VI108: the library this page lives under, read once per render; none during a server render. */
function currentPathname(): string | null {
  return typeof window === "undefined" ? null : window.location.pathname;
}

export function EmptyState({
  title,
  description,
  action,
  illustration,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  /** VI108: which line illustration to draw; by default the library of the current page, `false` for none. */
  illustration?: IllustrationKind | false;
}) {
  const kind = illustration === false ? null : (illustration ?? illustrationKindForPath(currentPathname()));
  return (
    <div className="rounded-panel border border-dashed border-rule bg-raised/30 px-4 py-10 text-center">
      {kind && <EmptyIllustration kind={kind} />}
      <p className="text-ui font-medium">{title}</p>
      <p className="mx-auto mt-1 max-w-lg text-ui leading-relaxed text-ink-3">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
