/**
 * Filesystem-safe name handling. The donor's renderTemplate had NONE of this
 * (fixtures/donor/naming-templates.json renders "Mission: Impossible" verbatim). Every rule is
 * deterministic: identical inputs always produce identical paths.
 */

/**
 * What replaces a colon: "delete" removes it, "dash" makes it " - ", "space" a space, and "smart"
 * (Sonarr/Radarr Smart Replace) makes ": " a " - " and any other colon a "-".
 */
export type ColonPolicy = "delete" | "dash" | "space" | "smart";
export const COLON_POLICIES: readonly ColonPolicy[] = ["delete", "dash", "space", "smart"];

/** Per-library colon settings, stored next to the naming templates. */
export const NAMING_COLON_KEYS = { movie: "naming.movieColon", episode: "naming.episodeColon" } as const;

export function parseColonPolicy(value: unknown): ColonPolicy | null {
  return COLON_POLICIES.find((policy) => policy === value) ?? null;
}

/** The colon settings among stored naming rows; an unreadable value is ignored (default applies). */
export function colonPoliciesFromSettings(
  rows: readonly { key: string; value: string }[]
): { movie?: ColonPolicy; episode?: ColonPolicy } {
  const out: { movie?: ColonPolicy; episode?: ColonPolicy } = {};
  for (const row of rows) {
    const policy = parseColonPolicy(row.value);
    if (!policy) continue;
    if (row.key === NAMING_COLON_KEYS.movie) out.movie = policy;
    else if (row.key === NAMING_COLON_KEYS.episode) out.episode = policy;
  }
  return out;
}

/**
 * Radarr/Sonarr "Colon Replacement" (a number in Sonarr v4, a name in Radarr) as a Mediarr policy;
 * null when Mediarr has no equivalent (Dash and Space Dash leave odd names like "Mission- Impossible").
 */
export function arrColonPolicy(value: unknown): ColonPolicy | null {
  if (value === 0 || value === "delete") return "delete";
  if (value === 3 || value === "spaceDashSpace") return "dash";
  if (value === 4 || value === "smart") return "smart";
  return null;
}

export interface SanitizePolicy {
  colonPolicy: ColonPolicy;
  /** replacement for other illegal characters */
  replacement: string;
}

export const DEFAULT_SANITIZE: SanitizePolicy = { colonPolicy: "dash", replacement: "" };

const WINDOWS_RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/** Sanitizes ONE path component (never a full path — separators are illegal inside components). */
export function sanitizeComponent(raw: string, policy: SanitizePolicy = DEFAULT_SANITIZE): string {
  let name = raw.normalize("NFC");

  // colon policy first (it has meaning worth preserving)
  if (policy.colonPolicy === "dash") name = name.replace(/\s*:\s*/g, " - ");
  else if (policy.colonPolicy === "smart") name = name.replace(/\s*:\s+/g, " - ").replace(/:/g, "-");
  else if (policy.colonPolicy === "delete") name = name.replace(/:/g, "");
  else name = name.replace(/\s*:\s*/g, " ");

  // path separators and traversal can NEVER survive into a component
  name = name.replace(/[/\\]/g, " ");
  // Windows-illegal characters (also unsafe over SMB from Linux)
  name = name.replace(/[<>:"|?*\x00-\x1f]/g, policy.replacement);
  // isolated dot runs left over from traversal attempts ("..") carry no information
  name = name.replace(/(?:^|\s)\.+(?=\s|$)/g, " ");
  // collapse whitespace introduced by replacements
  name = name.replace(/\s{2,}/g, " ").trim();
  // trailing dots/spaces are invalid on Windows/SMB
  name = name.replace(/[.\s]+$/g, "");
  // leading dots create hidden files from metadata — not allowed from titles
  name = name.replace(/^\.+/, "");

  if (name.length === 0) name = "_";
  if (WINDOWS_RESERVED.has(name.toUpperCase().split(".")[0]!)) name = `_${name}`;
  return name;
}

/** UTF-8 byte length — Linux NAME_MAX/PATH_MAX and SMB limits count bytes, not UTF-16 units. */
export function utf8Length(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Longest prefix of `value` within `maxBytes` UTF-8 bytes, never splitting a code point. */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Length(value) <= maxBytes) return value;
  let out = "";
  let used = 0;
  for (const codePoint of value) {
    const size = utf8Length(codePoint);
    if (used + size > maxBytes) break;
    out += codePoint;
    used += size;
  }
  return out;
}

/** Linux NAME_MAX: one path component may hold at most 255 bytes. */
export const NAME_MAX_BYTES = 255;
/**
 * The longest name Mediarr derives from a final file name: the recycle entry
 * `<uuid>-<name>` adds 37 bytes (the `.<name>.mediarr-partial` placement name adds 17), so a
 * final file name must leave that headroom below NAME_MAX.
 */
export const DERIVED_NAME_OVERHEAD_BYTES = 37;
export const FILE_NAME_MAX_BYTES = NAME_MAX_BYTES - DERIVED_NAME_OVERHEAD_BYTES;
const ELLIPSIS = "…";
const ELLIPSIS_BYTES = utf8Length(ELLIPSIS);

function capComponent(component: string, maxBytes: number): string {
  return utf8Length(component) > maxBytes
    ? `${truncateUtf8(component, maxBytes - ELLIPSIS_BYTES)}${ELLIPSIS}`
    : component;
}

/**
 * Deterministic path-length budgeting (S17: in UTF-8 BYTES). When the full path exceeds
 * maxLength bytes (default 240 to leave headroom under 260/255 limits) the FILE STEM is truncated
 * (never the extension), with an ellipsis marker. Every directory component is capped at 120
 * bytes and the file name at {@link FILE_NAME_MAX_BYTES} so the partial and recycle names derived
 * from it stay below NAME_MAX. Truncation never splits a surrogate pair or multi-byte character.
 */
export function truncatePath(fullPath: string, maxLength = 240): string {
  const sep = fullPath.includes("\\") ? "\\" : "/";
  const parts = fullPath.split(sep);
  const file = parts.pop()!;
  const dot = file.lastIndexOf(".");
  const ext = dot > 0 ? file.slice(dot) : "";
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const fileFits = utf8Length(file) <= FILE_NAME_MAX_BYTES;
  if (utf8Length(fullPath) <= maxLength && fileFits) return fullPath;

  // step 1: cap every directory component (long titles in folder names)
  const componentCap = 120;
  const cappedDirs = parts.map((p) => capComponent(p, componentCap));
  const dirLength = () => utf8Length(cappedDirs.join(sep)) + utf8Length(sep);
  const stemBudget = () =>
    Math.min(maxLength - dirLength(), FILE_NAME_MAX_BYTES) - utf8Length(ext) - ELLIPSIS_BYTES;
  let budget = stemBudget();

  // step 2: if directories still blow the budget, shrink the longest components until they fit
  if (budget < 8) {
    let remaining = 8 - budget;
    const shrinkable = cappedDirs
      .map((p, i) => ({ i, len: utf8Length(p) }))
      .sort((a, b) => b.len - a.len);
    for (const { i } of shrinkable) {
      if (remaining <= 0) break;
      const current = cappedDirs[i]!;
      const cut = Math.min(remaining, Math.max(0, utf8Length(current) - 12));
      if (cut > 0) {
        cappedDirs[i] = `${truncateUtf8(current, utf8Length(current) - cut - ELLIPSIS_BYTES)}${ELLIPSIS}`;
        remaining -= cut;
      }
    }
    budget = stemBudget();
    if (budget < 4)
      return truncateUtf8(cappedDirs.join(sep) + sep + stem, maxLength - utf8Length(ext)) + ext;
  }
  const newStem = utf8Length(stem) > budget ? `${truncateUtf8(stem, budget)}${ELLIPSIS}` : stem;
  return `${cappedDirs.join(sep)}${sep}${newStem}${ext}`;
}

/** Case-fold collision key for detecting names that collide on case-insensitive filesystems. */
export function caseFoldKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}
