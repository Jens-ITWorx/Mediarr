import { t } from "../i18n/messages.js";

/**
 * AU-I01: the subtitle target read explains an empty result with a stable `noticeCode`; the web shows
 * its own catalog text, so the Dutch interface never shows the server's English notice. An unknown
 * or missing code falls back to the caller's default text.
 */
export type SubtitleNoticeCode = "no_profile" | "analyze_and_profile" | "invalid_profile" | "analyze_first";

const KEYS = {
  no_profile: "subtitleNotice.noProfile",
  analyze_and_profile: "subtitleNotice.analyzeAndProfile",
  invalid_profile: "subtitleNotice.invalidProfile",
  analyze_first: "subtitleNotice.analyzeFirst",
} as const;

export function subtitleNoticeText(code: unknown): string | null {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(KEYS, code)
    ? t(KEYS[code as SubtitleNoticeCode])
    : null;
}

/** A notice that a language profile would resolve: the empty state offers to make one. */
export function subtitleNoticeNeedsProfile(code: unknown): boolean {
  return code === "no_profile" || code === "analyze_and_profile" || code === "invalid_profile";
}
