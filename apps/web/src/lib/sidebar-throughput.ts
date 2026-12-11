import { formatBytes } from "./format.js";
import { t } from "../i18n/messages.js";

/**
 * SN028: the live line under the sidebar ("▼ 42 MB/s · 3 active") that links to Downloads and
 * disappears when nothing runs. A speed no client reported is left out, never shown as 0 MB/s.
 */
export interface Throughput {
  active: number;
  downloading: number;
  bytesPerSecond: number | null;
}

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;

export function readThroughput(value: unknown): Throughput | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return null;
  const active = count(v.active);
  const downloading = count(v.downloading);
  if (active === null || downloading === null) return null;
  const speed = typeof v.bytesPerSecond === "number" && Number.isFinite(v.bytesPerSecond) && v.bytesPerSecond >= 0 ? v.bytesPerSecond : null;
  return { active, downloading, bytesPerSecond: speed };
}

/** The line's text, or null when nothing is active (the line then disappears). */
export function throughputLine(value: Throughput | null): string | null {
  if (!value || value.active === 0) return null;
  const busy = t("sn028.active", { count: value.active });
  return value.bytesPerSecond === null ? busy : `${t("sn028.speed", { speed: formatBytes(value.bytesPerSecond) })} · ${busy}`;
}

/** Poll quickly while something moves, slowly while idle. */
export function throughputPollMs(value: Throughput | null | undefined): number {
  return value && value.active > 0 ? 15_000 : 60_000;
}
