import type { ActivityItem } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { isRoutineHistoryJob, jobTypeLabel } from "./held-back.js";

/**
 * OM018: the audio format a release title advertises ("FLAC 24/96", "MP3 320"), or null.
 * This reads only the release name the indexer offered; it is labelled as such in the UI and
 * never stands in for the imported file's measured quality.
 */
export function releaseFormatHint(releaseTitle: string): string | null {
  const title = releaseTitle.toUpperCase();
  const hiRes = /\b24[\s_-]?BIT\b|\b24[/-](44|48|88|96|176|192)\b/.exec(title);
  const rate = /\b24[/-](44|48|88|96|176|192)\b/.exec(title)?.[1] ?? /\b(44|48|88|96|176|192)(?:[.,]\d)?\s?KHZ\b/.exec(title)?.[1];
  if (/\bFLAC\b/.test(title)) return hiRes ? `FLAC 24${rate ? `/${rate}` : ""}` : "FLAC";
  if (/\bALAC\b/.test(title)) return "ALAC";
  const mp3 = /\bMP3\b/.test(title);
  const bitrate = /\b(320|256|192|128)\s?(?:KBPS|K)?\b/.exec(title)?.[1];
  if (mp3 || /\bV0\b/.test(title)) return /\bV0\b/.test(title) ? "MP3 V0" : bitrate ? `MP3 ${bitrate}` : "MP3";
  if (/\b(AAC|M4A)\b/.test(title)) return "AAC";
  if (/\bOPUS\b/.test(title)) return "OPUS";
  return null;
}

function via(item: Pick<ActivityItem, "source" | "client">): string {
  const source = item.source?.trim();
  return source ? t("historySentence.via", { source }) : "";
}

function by(item: Pick<ActivityItem, "actor">): string {
  if (!item.actor) return "";
  if (item.actor.kind === "system") return t("historySentence.automatic");
  return item.actor.name ? t("historySentence.by", { name: item.actor.name }) : t("historySentence.byRemoved");
}

/**
 * OM018: one readable sentence for a history row, built only from what the activity record says.
 * Download rows read as "FLAC downloaded via indexer X"; other rows fall back to their
 * label and state. Nothing is inferred that the record does not hold (for example which file a
 * download replaced is not part of an activity row, so it is never claimed).
 */
export function historySentence(
  item: Pick<ActivityItem, "type" | "phase" | "state" | "entityTitle" | "representation" | "source" | "client" | "error" | "actor">
): string {
  const tail = `${via(item)}${by(item)}`;
  if (item.type === "acquisition" || item.type === "soulseek-acquisition") {
    const format = releaseFormatHint(item.entityTitle) ?? t("historySentence.release");
    switch (item.phase) {
      case "COMPLETED":
        return t("historySentence.imported", { format, tail });
      case "DOWNLOADED":
      case "VERIFYING":
      case "IMPORTING":
      case "POST_PROCESSING":
        return t("historySentence.downloaded", { format, tail });
      case "FAILED":
        return item.error
          ? t("historySentence.failedWhy", { format, tail, why: item.error.whatHappened })
          : t("historySentence.failed", { format, tail });
      case "CANCELLED":
        return t("historySentence.cancelled", { format, tail });
      case "BLOCKED":
        return t("historySentence.blocked", { format, tail });
      default:
        return t("historySentence.inProgress", { format, tail });
    }
  }
  const what = item.representation ?? item.state.replaceAll("_", " ").toLowerCase();
  const base = item.entityTitle ? `${item.entityTitle}: ${what}` : what;
  return item.phase === "FAILED" && item.error ? `${base} — ${item.error.whatHappened}${tail}` : `${base}${tail}`;
}

/** AU-E11: the shared job vocabulary retains the existing past-tense history labels. */
export function historyTypeLabel(type: string): string | null {
  // Nonroutine history already carries its contextual entity title. Do not replace
  // it with a broader family label merely because the operational job is now named.
  return isRoutineHistoryJob(type) ? jobTypeLabel(type, "history") : null;
}

export interface HistoryGroup<T> {
  item: T;
  /** How many consecutive identical rows this one stands for (1 = just itself). */
  count: number;
  /** The oldest timestamp in the run, for "3–10 nov". */
  firstAt: string;
}

/**
 * AU-E11: a daily job writes the same successful row every day; consecutive rows of a routine job
 * type with the same phase and state and no error collapse into one with a count, so a real event is not
 * pushed out of the short history by routine work. Failures never collapse.
 */
export function groupHistory<T extends Pick<ActivityItem, "type" | "phase" | "state" | "error" | "updatedAt">>(items: readonly T[]): HistoryGroup<T>[] {
  const groups: HistoryGroup<T>[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (
      last &&
      // only routine system jobs collapse; a person's action is always its own row
      isRoutineHistoryJob(item.type) &&
      !item.error &&
      !last.item.error &&
      item.phase !== "FAILED" &&
      last.item.type === item.type &&
      last.item.phase === item.phase &&
      last.item.state === item.state
    ) {
      last.count += 1;
      last.firstAt = item.updatedAt;
      continue;
    }
    groups.push({ item, count: 1, firstAt: item.updatedAt });
  }
  return groups;
}
