import type { ReactNode } from "react";
import type { IllustrationKind } from "../../lib/empty-illustration.js";

/**
 * VI108: line illustrations for empty states. One set, drawn alike: 1.5 px strokes in the quiet ink,
 * rounded joins, and exactly one gold accent per drawing. Decorative only; the empty state's text
 * says what is missing.
 */
const INK = "currentColor";
const ACCENT = "var(--color-accent)";

function ink(children: ReactNode) {
  return (
    <g fill="none" stroke={INK}>
      {children}
    </g>
  );
}
function accent(children: ReactNode) {
  return (
    <g fill="none" stroke={ACCENT}>
      {children}
    </g>
  );
}

const DRAWINGS: Record<IllustrationKind, ReactNode> = {
  movie: (
    <>
      {ink(
        <>
          <rect x="16" y="30" width="64" height="32" rx="3" />
          <path d="M16 30 L19 18 H81 L80 30" />
          <path d="M31 18 L28 30 M45 18 L42 30 M59 18 L56 30 M73 18 L70 30" />
        </>
      )}
      {accent(<path d="M43 39 V53 L55 46 Z" />)}
    </>
  ),
  series: (
    <>
      {ink(
        <>
          <rect x="14" y="16" width="68" height="44" rx="5" />
          <path d="M38 8 L48 16 L58 8" />
          <path d="M36 66 H60" />
        </>
      )}
      {accent(<path d="M26 40 q6 -8 12 0 t12 0 t12 0 t8 0" />)}
    </>
  ),
  music: (
    <>
      {ink(
        <>
          <circle cx="38" cy="38" r="24" />
          <circle cx="38" cy="38" r="8" />
          <circle cx="38" cy="38" r="1.5" />
          <path d="M24 26 a18 18 0 0 1 10 -6" />
        </>
      )}
      {accent(
        <>
          <path d="M74 50 V18 L86 22" />
          <circle cx="70" cy="51" r="4" />
        </>
      )}
    </>
  ),
  book: (
    <>
      {ink(
        <>
          <path d="M48 22 C38 16 24 16 14 20 V58 C24 54 38 54 48 60 C58 54 72 54 82 58 V20 C72 16 58 16 48 22 Z" />
          <path d="M48 22 V60" />
          <path d="M22 30 C28 28 34 28 40 30 M22 38 C28 36 34 36 40 38" />
        </>
      )}
      {accent(<path d="M64 18 V36 L68 32 L72 36 V17" />)}
    </>
  ),
  audiobook: (
    <>
      {ink(
        <>
          <path d="M22 50 V40 a26 26 0 0 1 52 0 V50" />
          <rect x="16" y="46" width="10" height="16" rx="3" />
          <rect x="70" y="46" width="10" height="16" rx="3" />
        </>
      )}
      {accent(<path d="M42 50 V56 M48 46 V60 M54 50 V56" />)}
    </>
  ),
  comic: (
    <>
      {ink(
        <>
          <rect x="14" y="12" width="68" height="50" rx="3" />
          <path d="M42 12 V36 M14 36 H82 M58 36 V62" />
        </>
      )}
      {accent(
        <path d="M52 17 H74 a3 3 0 0 1 3 3 V27 a3 3 0 0 1 -3 3 H61 L56 34 V30 H52 a3 3 0 0 1 -3 -3 V20 a3 3 0 0 1 3 -3 Z" />
      )}
    </>
  ),
  podcast: (
    <>
      {ink(
        <>
          <rect x="38" y="10" width="20" height="32" rx="10" />
          <path d="M30 34 a18 18 0 0 0 36 0" />
          <path d="M48 52 V62 M38 62 H58" />
        </>
      )}
      {accent(<path d="M74 22 a12 12 0 0 1 0 18 M80 16 a20 20 0 0 1 0 30" />)}
    </>
  ),
  game: (
    <>
      {ink(
        <>
          <path d="M30 24 H66 a14 14 0 0 1 14 14 V44 a10 10 0 0 1 -18 6 L58 46 H38 L34 50 a10 10 0 0 1 -18 -6 V38 a14 14 0 0 1 14 -14 Z" />
          <path d="M30 32 V42 M25 37 H35" />
        </>
      )}
      {accent(
        <>
          <circle cx="62" cy="34" r="2.5" />
          <circle cx="68" cy="40" r="2.5" />
        </>
      )}
    </>
  ),
};

export function EmptyIllustration({ kind }: { kind: IllustrationKind }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 96 72"
      width="96"
      height="72"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      data-empty-illustration={kind}
      className="mx-auto mb-3 block h-16 w-auto text-ink-3"
    >
      {DRAWINGS[kind]}
    </svg>
  );
}
