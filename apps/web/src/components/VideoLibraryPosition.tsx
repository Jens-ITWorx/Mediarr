import { useEffect, useRef, useState } from "react";
import type { VideoLibraryJumpIndex, VideoLibraryJumpResult, VideoLibraryJumpSelection } from "../lib/video-library-jump.js";
import { nextVideoLibraryJumpToken, videoLibraryJumpTokenAtPointer } from "../lib/video-library-jump.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";

export function videoPositionLabel(token: string): string {
  return token === "other" ? t("videoPosition.other") : token === "unknown" ? t("videoPosition.unknown") : token;
}

/** One thumb-sized slider: tiny visual ticks are never individual touch targets. */
export function VideoLibraryPosition({ index, result, busy, onJump }: {
  index: VideoLibraryJumpIndex | undefined;
  result: VideoLibraryJumpResult | undefined;
  busy: boolean;
  onJump: (selection: VideoLibraryJumpSelection) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const drag = useRef<number | null>(null);
  const scrolled = useRef<string | null>(null);
  const [preview, setPreview] = useState<string>();
  const buckets = index?.state === "ready" ? index.buckets : [];
  const tokens: string[] = buckets.map(bucket => bucket.token);
  const token = preview && tokens.includes(preview) ? preview : result?.state === "positioned" && tokens.includes(result.token) ? result.token : tokens[0];
  const position = Math.max(0, tokens.indexOf(token ?? ""));
  const disabled = busy || index?.state !== "ready" || !tokens.length;
  useEffect(() => {
    if (busy || result?.state !== "positioned") return;
    const key = `${result.kind}:${result.token}:${result.targetId}:${result.firstOffset}`;
    if (scrolled.current === key) return;
    const frames: number[] = [];
    const align = (remaining: number) => {
      const container = rail.current?.closest("[data-video-library-position]");
      const target = Array.from(container?.querySelectorAll<HTMLElement>("[data-library-id]") ?? []).find(element => element.dataset.libraryId === result.targetId);
      if (!target) return;
      target.scrollIntoView({ block: "start", behavior: "instant" });
      // content-visibility materializes earlier cards after the first scroll. Correct the
      // resulting layout shift over two frames, without a persistent scroll observer.
      if (remaining) frames.push(requestAnimationFrame(() => align(remaining - 1)));
      else scrolled.current = key;
    };
    frames.push(requestAnimationFrame(() => align(2)));
    return () => frames.forEach(cancelAnimationFrame);
  }, [result, busy]);
  useEffect(() => { drag.current = null; setPreview(undefined); scrolled.current = null; }, [index]);
  const at = (y: number) => {
    const bounds = rail.current?.getBoundingClientRect();
    return bounds ? videoLibraryJumpTokenAtPointer(y, bounds.top, bounds.bottom, tokens) : undefined;
  };
  const commit = (next: string | undefined) => {
    const bucket = buckets.find(item => item.token === next);
    if (!disabled && bucket && index?.state === "ready") { setPreview(bucket.token); onJump({ kind: index.kind, token: bucket.token }); }
  };
  if (index?.state === "unsupported") return null;
  return <div className="video-position-sticky">
    <div className="mb-1 grid justify-items-center gap-1 text-center text-label font-semibold text-ink-2" aria-hidden="true">{index?.state === "ready" && index.kind === "decade" ? t("videoPosition.years") : "A–Z"}</div>
    <div ref={rail} role="slider" tabIndex={0} aria-label={t("videoPosition.label")} aria-orientation="vertical"
      aria-valuemin={0} aria-valuemax={Math.max(0, tokens.length - 1)} aria-valuenow={position}
      aria-valuetext={disabled ? t("videoPosition.unavailable") : t("videoPosition.value", { value: videoPositionLabel(token!), count: formatNumber(buckets[position]!.count) })}
      aria-disabled={disabled} className={`video-position-rail ${disabled ? "opacity-50" : ""}`}
      onKeyDown={event => {
        const key = event.key;
        if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(key)) return;
        event.preventDefault();
        commit(nextVideoLibraryJumpToken(tokens, token, key as Parameters<typeof nextVideoLibraryJumpToken>[2]));
      }}
      onPointerDown={event => {
        if (disabled || !event.isPrimary || event.button !== 0) return;
        drag.current = event.pointerId; event.currentTarget.setPointerCapture(event.pointerId); setPreview(at(event.clientY));
      }}
      onPointerMove={event => { if (drag.current === event.pointerId && !disabled) setPreview(at(event.clientY)); }}
      onPointerUp={event => {
        if (drag.current !== event.pointerId) return;
        drag.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        commit(at(event.clientY));
      }}
      onPointerCancel={() => { drag.current = null; setPreview(undefined); }}
      onLostPointerCapture={() => { drag.current = null; }}
    >
      {buckets.length ? buckets.map(bucket => <span key={bucket.token} aria-hidden="true" className={bucket.token === token ? "bg-accent-muted font-semibold text-accent" : "text-ink-3"}>{bucket.token === "other" ? "#" : bucket.token === "unknown" ? "?" : bucket.token}</span>) : <span aria-hidden="true">…</span>}
    </div>
    {preview && !disabled && <output className="video-position-preview" aria-live="off">{videoPositionLabel(preview)}</output>}
  </div>;
}
