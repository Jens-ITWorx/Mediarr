import { t, type MessageKey } from "../i18n/messages.js";

/**
 * FE051: files the media server reported transcoding on two or more evenings (from
 * `/integrations/transcode-problems`), plus the advice each cause leads to.
 */
export type TranscodeCause = "video-codec" | "audio-codec" | "burned-subtitle" | "bitrate" | "container" | "unknown";

export interface TranscodeProblem {
  key: string;
  title: string | null;
  times: number;
  lastSeen: string;
  causes: { cause: TranscodeCause; times: number }[];
  videoFrom: string | null;
  audioFrom: string | null;
  owner: { kind: "movie" | "series"; id: string } | null;
}

export interface TranscodeProblems {
  version: 1;
  windowDays: number;
  observations: number;
  problems: TranscodeProblem[];
}

const CAUSES: readonly TranscodeCause[] = ["video-codec", "audio-codec", "burned-subtitle", "bitrate", "container", "unknown"];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function readTranscodeProblems(value: unknown): TranscodeProblems {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.problems) || typeof value.windowDays !== "number")
    throw new Error(t("transcodeProblems.invalid"));
  const problems: TranscodeProblem[] = [];
  for (const row of value.problems) {
    if (!isRecord(row) || typeof row.key !== "string" || typeof row.times !== "number" || !Array.isArray(row.causes))
      throw new Error(t("transcodeProblems.invalid"));
    const owner: TranscodeProblem["owner"] =
      isRecord(row.owner) && (row.owner.kind === "movie" || row.owner.kind === "series") && typeof row.owner.id === "string"
        ? { kind: row.owner.kind, id: row.owner.id }
        : null;
    problems.push({
      key: row.key,
      title: typeof row.title === "string" ? row.title : null,
      times: row.times,
      lastSeen: typeof row.lastSeen === "string" ? row.lastSeen : "",
      causes: row.causes
        .filter((entry): entry is { cause: TranscodeCause; times: number } =>
          isRecord(entry) && CAUSES.includes(entry.cause as TranscodeCause) && typeof entry.times === "number")
        .map((entry) => ({ cause: entry.cause, times: entry.times })),
      videoFrom: typeof row.videoFrom === "string" ? row.videoFrom : null,
      audioFrom: typeof row.audioFrom === "string" ? row.audioFrom : null,
      owner,
    });
  }
  return {
    version: 1,
    windowDays: value.windowDays,
    observations: typeof value.observations === "number" ? value.observations : 0,
    problems,
  };
}

/** The label of a cause. */
export const transcodeCauseLabel = (cause: TranscodeCause): MessageKey => `transcodeProblems.cause.${cause}` as MessageKey;

/** What would stop this file from transcoding, for the most frequent cause. */
export function transcodeAdvice(problem: Pick<TranscodeProblem, "causes">): MessageKey {
  const top = problem.causes[0]?.cause ?? "unknown";
  return `transcodeProblems.advice.${top}` as MessageKey;
}
