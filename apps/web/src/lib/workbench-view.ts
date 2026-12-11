import { t } from "../i18n/messages.js";
import type { StateTone } from "../components/ui/index.js";

/**
 * Pure view helpers for the Import Workbench (OP094, OP097, OP099, OP100, OP103). Kept out of the
 * page so the wording and the choices are testable without a browser.
 */

export interface PathSegment {
  text: string;
  changed: boolean;
}

/**
 * OP097: a path split into segments with the ones that differ from the other path marked. The
 * shared leading and trailing segments stay plain, so "/downloads/Dune.2021/Dune.mkv" →
 * "/movies/Dune (2021)/Dune.mkv" marks only the folders that actually change.
 */
export function pathDiff(from: string, to: string): { from: PathSegment[]; to: PathSegment[] } {
  const a = from.split("/");
  const b = to.split("/");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail += 1;
  const mark = (parts: string[]): PathSegment[] =>
    parts.map((text, index) => ({ text, changed: index >= head && index < parts.length - tail }));
  return { from: mark(a), to: mark(b) };
}

/** OP099: an unpacked file's state as icon plus word, never colour alone. */
export function unpackOutputChip(state: string): { tone: StateTone; icon: string; label: string } {
  switch (state) {
    case "declared-present":
      return { tone: "success", icon: "check_circle", label: t("workbenchView.unpack.present") };
    case "declared-missing":
      return { tone: "warning", icon: "help", label: t("workbenchView.unpack.missing") };
    case "undeclared":
      return { tone: "danger", icon: "add_circle", label: t("workbenchView.unpack.extra") };
    case "filtered":
      return { tone: "neutral", icon: "filter_alt", label: t("workbenchView.unpack.filtered") };
    default:
      return { tone: "neutral", icon: "more_horiz", label: state };
  }
}

/** OP103: how many reviewable orphans there are and how much space they hold together. */
export function reclaimableOrphans(candidates: ReadonlyArray<{ ready: boolean; sizeBytes: number }>): {
  count: number;
  bytes: number;
} {
  const ready = candidates.filter((candidate) => candidate.ready);
  return { count: ready.length, bytes: ready.reduce((sum, candidate) => sum + Math.max(0, candidate.sizeBytes), 0) };
}

/** OP094: where the person came from when an Activity failure opened the Workbench. */
export function workbenchOrigin(search: string): { mode: "repair" | "reconciliation"; ref: string; backHref: string } | null {
  const params = new URLSearchParams(search);
  const mode = params.get("mode");
  const ref = params.get("ref");
  if ((mode !== "repair" && mode !== "reconciliation") || !ref) return null;
  const back = new URLSearchParams({ tab: "attention", open: ref });
  return { mode, ref, backHref: `/activity?${back.toString()}` };
}

/** OP100: the source root this device used last, when it still exists. */
export const LAST_ROOT_KEY = "mediarr.workbench.lastRoot";
export function preferredRoot<T extends { id: string }>(stored: string | null, roots: readonly T[]): T | null {
  if (!stored) return null;
  return roots.find((root) => root.id === stored) ?? null;
}
