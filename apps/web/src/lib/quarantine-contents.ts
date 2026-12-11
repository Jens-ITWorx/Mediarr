import { t } from "../i18n/messages.js";

export interface QuarantineContentsView {
  state: "unchanged" | "changed" | "missing" | "not_a_file" | "outside_root";
  sizeBytes: number | null;
  declaredKind: string | null;
  detectedType: string | null;
  classificationNow: string | null;
  payload: { id: string; name: string; sizeBytes: number; classification: string }[];
}

/** OP083: whether the quarantined file is still the one that was contained, in plain words. */
export function quarantineStateText(state: QuarantineContentsView["state"]): { text: string; warning: boolean } {
  switch (state) {
    case "unchanged":
      return { text: t("quarantineContents.unchanged"), warning: false };
    case "changed":
      return { text: t("quarantineContents.changed"), warning: true };
    case "missing":
      return { text: t("quarantineContents.missing"), warning: true };
    case "not_a_file":
      return { text: t("quarantineContents.notAFile"), warning: true };
    default:
      return { text: t("quarantineContents.outsideRoot"), warning: true };
  }
}

/** "Claims media (.mkv), bytes say: matroska" — or that the bytes are not recognised. */
export function quarantineBytesText(view: Pick<QuarantineContentsView, "declaredKind" | "detectedType">): string | null {
  if (!view.declaredKind) return null;
  return view.detectedType
    ? t("quarantineContents.bytes", { declared: view.declaredKind, detected: view.detectedType })
    : t("quarantineContents.bytesUnknown", { declared: view.declaredKind });
}
