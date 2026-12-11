import { formatDateTime } from "../lib/format.js";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../i18n/messages.js";
import type { CalendarEntry } from "../lib/calendar.js";
import { mediaKindIcon } from "../lib/media-icons.js";
import { useArtworkRequest } from "./artwork-request.js";
import { leanPosterSrc } from "../lib/poster-srcset.js";
import { UiIcon } from "./UiIcon.js";
import { StateChip, type StateTone } from "./ui/index.js";

const SHOW_DELAY_MS = 300;
const HIDE_DELAY_MS = 160;
const GAP = 6;
const MARGIN = 8;

/**
 * VI025: a small card with poster, episode, status and a link, opened by hovering a calendar chip
 * or by a first tap on a touch screen (the second tap, or the card's link, opens the title). The
 * chip's own link already names the title and status for keyboard and screen reader users, so the
 * card adds the picture for pointer users without becoming a second, keyboard-only stop.
 */
export function CalendarEntryPreview({
  entry,
  statusText,
  statusTone,
  kindText,
  open: openLink,
  children,
}: {
  entry: CalendarEntry;
  statusText: string;
  statusTone: StateTone;
  kindText: string;
  open: ReactNode;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const pointer = useRef<string>("mouse");
  const [visible, setVisible] = useState(false);

  const schedule = useCallback((next: boolean, delay: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setVisible(next), delay);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    const element = card.current;
    const trigger = anchor.current;
    if (!visible || !element || !trigger) return;
    element.showPopover?.();
    const box = trigger.getBoundingClientRect();
    const size = element.getBoundingClientRect();
    const below = box.bottom + GAP;
    const top = below + size.height <= window.innerHeight - MARGIN ? below : Math.max(MARGIN, box.top - size.height - GAP);
    const left = Math.min(Math.max(MARGIN, box.left), window.innerWidth - size.width - MARGIN);
    element.style.top = `${top}px`;
    element.style.left = `${left}px`;
    const close = () => setVisible(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.contains(target) && !element.contains(target)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("scroll", close, true);
      if (element.isConnected) element.hidePopover?.();
    };
  }, [visible]);

  return (
    <>
      <span
        ref={anchor}
        className="block"
        onPointerDown={(event) => {
          pointer.current = event.pointerType;
        }}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") schedule(true, SHOW_DELAY_MS);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") schedule(false, HIDE_DELAY_MS);
        }}
        onClickCapture={(event) => {
          // First tap on a touch screen shows the card; the link only follows on the second tap.
          if (pointer.current === "touch" && !visible) {
            event.preventDefault();
            setVisible(true);
          }
        }}
      >
        {children}
      </span>
      {visible && (
        <div
          ref={card}
          popover="manual"
          role="group"
          aria-label={entry.title}
          onPointerEnter={() => schedule(true, 0)}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") schedule(false, HIDE_DELAY_MS);
          }}
          className="fixed m-0 w-72 max-w-[calc(100vw-1rem)] rounded-sheet border border-rule-strong bg-overlay p-3 text-ink shadow-e3"
        >
          <PreviewBody entry={entry} statusText={statusText} statusTone={statusTone} kindText={kindText} openLink={openLink} />
        </div>
      )}
    </>
  );
}

function PreviewBody({
  entry,
  statusText,
  statusTone,
  kindText,
  openLink,
}: {
  entry: CalendarEntry;
  statusText: string;
  statusTone: StateTone;
  kindText: string;
  openLink: ReactNode;
}) {
  const artwork = useArtworkRequest(leanPosterSrc(entry.posterUrl));
  const showArt = !!entry.posterUrl && !artwork.failed;
  return (
    <div className="flex gap-3">
      <span
        aria-hidden="true"
        className="grid aspect-[2/3] w-16 shrink-0 place-items-center overflow-hidden rounded-poster bg-interactive text-ink-3 ring-1 ring-inset ring-rule"
      >
        {showArt ? (
          <img
            key={artwork.imageKey}
            src={artwork.imageSrc ?? undefined}
            alt=""
            decoding="async"
            onError={artwork.markFailed}
            className="h-full w-full object-cover"
          />
        ) : (
          <UiIcon name={mediaKindIcon(entry.domain)} className="text-title" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-ui font-semibold leading-snug">{entry.title}</p>
        {entry.detail && <p className="mt-0.5 line-clamp-2 text-meta text-ink-2">{entry.detail}</p>}
        <p className="mt-0.5 text-meta text-ink-3">{kindText}</p>
        {entry.at && (
          <p className="text-meta text-ink-3">
            {formatDateTime(entry.at)}
          </p>
        )}
        <div className="mt-2">
          <StateChip tone={statusTone}>{statusText}</StateChip>
        </div>
        {!entry.parentId && entry.domain !== "audiobook" ? (
          <p className="mt-2 text-meta text-ink-3">{t("vima.calendar.noDetailPage")}</p>
        ) : (
          <div className="mt-2 -ml-2">{openLink}</div>
        )}
      </div>
    </div>
  );
}
