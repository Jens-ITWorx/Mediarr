import path from "node:path";
import { classifySidecar, isTitleArtworkSuffix, type SidecarKind } from "./sidecars.js";

const caseFoldKey = (name: string): string => name.normalize("NFC").toLowerCase();
const VIDEO_EXTENSIONS = new Set([
  ".mkv",
  ".mp4",
  ".avi",
  ".mov",
  ".wmv",
  ".m4v",
  ".webm",
  ".ts",
  ".m2ts",
  ".mpg",
  ".mpeg",
  ".flv",
  ".vob",
  ".ogv",
]);

export interface RenameCompanion {
  currentPath: string;
  proposedPath: string | null;
  kind: SidecarKind;
  status: "ready" | "unchanged" | "needs_review" | "preserved";
  language: string | null;
  forced: boolean;
  hearingImpaired: boolean;
  warnings: string[];
}

export function planRenameCompanions(input: {
  sourcePath: string;
  targetPath: string;
  names: readonly string[];
  targetNames?: readonly string[];
}): RenameCompanion[] {
  const source = path.parse(input.sourcePath);
  const target = path.parse(input.targetPath);
  const names = [...new Set(input.names)];
  const targetNames = source.dir === target.dir ? names : input.targetNames;
  for (const name of [...names, ...(targetNames ?? [])]) {
    if (!name || /[\\/\0]/.test(name) || name === "." || name === "..") {
      throw new Error("Companion candidates must be a directory entry name, not a path");
    }
  }
  const foldedNames = new Map<string, string[]>();
  for (const name of targetNames ?? []) {
    const key = caseFoldKey(name);
    foldedNames.set(key, [...(foldedNames.get(key) ?? []), name]);
  }
  const rows: RenameCompanion[] = [];
  for (const name of names) {
    if (name === source.base) continue;
    const titleArtwork =
      name.startsWith(`${source.name}-`) && isTitleArtworkSuffix(name.slice(source.name.length));
    const associated = titleArtwork || name.startsWith(`${source.name}.`);
    const suffix = associated ? name.slice(source.name.length) : "";
    // Classify the suffix only: dot-separated words in a media title are not subtitle metadata.
    const classified = titleArtwork
      ? { kind: "artwork" as const, language: null, forced: false, hearingImpaired: false }
      : classifySidecar(associated ? `asset${suffix}` : name);
    if (!associated && classified.kind !== "artwork") continue;
    const currentPath = path.join(source.dir, name);
    const row: RenameCompanion = {
      currentPath,
      proposedPath: currentPath,
      ...classified,
      status: "preserved",
      warnings: [],
    };
    if (!associated || classified.kind === "unknown") {
      row.warnings.push(
        associated
          ? "Unknown companion is preserved at its current path."
          : "Folder-shared artwork is preserved at its current path."
      );
      rows.push(row);
      continue;
    }
    const ext = path.extname(name).toLowerCase();
    const tokens = suffix.slice(1, -ext.length).split(".").filter(Boolean);
    if (classified.kind === "subtitle") {
      if (tokens.some((token) => !/^(?:[a-z]{2,3}(?:-[a-z]{2})?|forced|sdh|hi|cc)$/i.test(token))) {
        row.warnings.push("Subtitle basename suffix is ambiguous; no association is assumed.");
      }
      const languages = new Set(
        tokens
          .filter((token) => /^(?!forced$|sdh$|hi$|cc$)[a-z]{2,3}(?:-[a-z]{2})?$/i.test(token))
          .map((token) => token.toLowerCase())
      );
      if (languages.size > 1)
        row.warnings.push("Multiple subtitle language tokens conflict; no language is chosen.");
      if (!languages.size && tokens.some((token) => token.toLowerCase() === "hi"))
        row.warnings.push("Bare hi is ambiguous between Hindi and a hearing-impaired flag.");
      if (ext === ".idx" || ext === ".sub") {
        const partner = name.slice(0, -ext.length) + (ext === ".idx" ? ".sub" : ".idx");
        if (names.filter((entry) => caseFoldKey(entry) === caseFoldKey(partner)).length !== 1) {
          row.warnings.push("Paired IDX/SUB companion evidence is incomplete.");
        }
      }
    } else if (!titleArtwork && (classified.kind !== "nfo" || suffix.toLowerCase() !== ".nfo")) {
      // An image holds no paths; anything else may name the old location inside it.
      row.warnings.push("This companion may contain internal path references and needs review.");
    }
    if (
      names.some((entry) => {
        if (entry === source.base || !VIDEO_EXTENSIONS.has(path.extname(entry).toLowerCase()))
          return false;
        const stem = caseFoldKey(path.parse(entry).name);
        return stem === caseFoldKey(source.name) || caseFoldKey(name).startsWith(`${stem}.`);
      })
    )
      row.warnings.push("A competing media basename makes companion association ambiguous.");
    if (!targetNames)
      row.warnings.push(
        "Destination directory evidence is unavailable for this companion proposal."
      );
    if (row.warnings.length) {
      row.proposedPath = null;
      row.status = "needs_review";
      rows.push(row);
      continue;
    }
    row.proposedPath = path.join(target.dir, `${target.name}${suffix}`);
    if (row.proposedPath === row.currentPath) {
      row.status = "unchanged";
    } else if (caseFoldKey(row.proposedPath) === caseFoldKey(row.currentPath)) {
      row.status = "needs_review";
      row.warnings.push(
        "Case-only companion rename requires a separately reviewed execution plan."
      );
    } else {
      row.status = "ready";
      if (targetNames) {
        const occupants = foldedNames.get(caseFoldKey(path.basename(row.proposedPath))) ?? [];
        if (occupants.some((occupant) => occupant !== name)) {
          row.status = "needs_review";
          row.warnings.push("The companion target is occupied by a case-fold-equivalent entry.");
        }
      }
    }
    rows.push(row);
  }
  const destinations = new Map<string, RenameCompanion[]>();
  const pairs = new Map<string, RenameCompanion[]>();
  for (const row of rows) {
    if (row.status !== "preserved" && row.proposedPath) {
      const key = caseFoldKey(row.proposedPath);
      destinations.set(key, [...(destinations.get(key) ?? []), row]);
    }
    if (
      row.kind === "subtitle" &&
      [".idx", ".sub"].includes(path.extname(row.currentPath).toLowerCase())
    ) {
      const key = caseFoldKey(row.currentPath.slice(0, -4));
      pairs.set(key, [...(pairs.get(key) ?? []), row]);
    }
  }
  for (const group of destinations.values()) {
    if (group.length < 2) continue;
    for (const row of group) {
      row.status = "needs_review";
      row.warnings.push("Multiple companions resolve to case-fold-equivalent target paths.");
    }
  }
  for (const group of pairs.values()) {
    if (!group.some((row) => row.status === "needs_review")) continue;
    for (const row of group) {
      row.status = "needs_review";
      row.proposedPath = null;
      row.warnings.push("Both IDX/SUB members require review when either member is unsafe.");
    }
  }
  return rows.sort((a, b) =>
    a.currentPath < b.currentPath ? -1 : a.currentPath > b.currentPath ? 1 : 0
  );
}
