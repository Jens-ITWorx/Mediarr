/** FS034 — extras found in a movie's own folder. */
export type ExtraKind =
  | "trailer"
  | "featurette"
  | "behindthescenes"
  | "deleted"
  | "interview"
  | "scene"
  | "short"
  | "other";

export interface LocalExtrasResponse {
  folders: number;
  truncated: boolean;
  extras: Array<{ name: string; relativePath: string; kind: ExtraKind; sizeBytes: number; durationSeconds: number | null }>;
}

const KEYS = {
  trailer: "localExtras.kind.trailer",
  featurette: "localExtras.kind.featurette",
  behindthescenes: "localExtras.kind.behindthescenes",
  deleted: "localExtras.kind.deleted",
  interview: "localExtras.kind.interview",
  scene: "localExtras.kind.scene",
  short: "localExtras.kind.short",
  other: "localExtras.kind.other",
} as const;

/** The translated label key for an extra kind; unknown kinds read as "other". */
export function extraKindKey(kind: string): (typeof KEYS)[ExtraKind] {
  return KEYS[(kind in KEYS ? kind : "other") as ExtraKind];
}
