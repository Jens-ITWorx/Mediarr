import { t } from "../i18n/messages.js";
export const SUBTITLE_TARGET_PAGE_SIZE = 50;
export interface SubtitleTargetCursor {
  fileOffset: number;
  targetOffset: number;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const cursor = (value: unknown): value is SubtitleTargetCursor =>
  record(value) &&
  Number.isInteger(value.fileOffset) &&
  Number(value.fileOffset) >= 0 &&
  Number(value.fileOffset) <= 1_000_000 &&
  Number.isInteger(value.targetOffset) &&
  Number(value.targetOffset) >= 0 &&
  Number(value.targetOffset) <= 63;

export function subtitleTargetPagination(value: unknown, expected: SubtitleTargetCursor) {
  if (
    !record(value) ||
    !cursor(value) ||
    !cursor(expected) ||
    value.limit !== SUBTITLE_TARGET_PAGE_SIZE ||
    value.fileOffset !== expected.fileOffset ||
    value.targetOffset !== expected.targetOffset ||
    !Number.isInteger(value.scannedFiles) ||
    Number(value.scannedFiles) < 0 ||
    Number(value.scannedFiles) > SUBTITLE_TARGET_PAGE_SIZE ||
    typeof value.bounded !== "boolean" ||
    (value.next !== null &&
      (!cursor(value.next) ||
        value.bounded ||
        Number(value.scannedFiles) === 0 ||
        !(
          (value.next.fileOffset === expected.fileOffset + Number(value.scannedFiles) &&
            value.next.targetOffset === 0) ||
          (value.next.fileOffset === expected.fileOffset + Number(value.scannedFiles) - 1 &&
            value.next.targetOffset > 0 &&
            (value.next.fileOffset !== expected.fileOffset ||
              value.next.targetOffset > expected.targetOffset))
        )))
  )
    throw new Error(t("residual.unverified_missing_subtitle_target_page_a238db"));
  return {
    limit: SUBTITLE_TARGET_PAGE_SIZE,
    ...expected,
    scannedFiles: Number(value.scannedFiles),
    next: value.next as SubtitleTargetCursor | null,
    bounded: value.bounded,
  };
}
