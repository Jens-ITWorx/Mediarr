/** OM118 — the creator preview before subscribing. */
export interface CreatorPreviewResponse {
  status: "ok" | "invalid" | "unavailable";
  items: Array<{ title: string; publishedAt: string | null; durationSeconds: number | null }>;
  estimate: {
    videosPerMonth: number | null;
    averageSeconds: number | null;
    bytesPerMonth: number | null;
    basisVideos: number;
  } | null;
}

/** "12:05" or "1:02:03"; null when the length is unknown. */
export function previewDuration(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
