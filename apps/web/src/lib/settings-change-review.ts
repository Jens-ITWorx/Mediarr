export interface SettingsChange {
  field: string;
  oldValue: string;
  newValue: string;
}

const SECRET = /(?:secret|password|token|credential|api.?key|cookie|private.?key)/i;
const SENSITIVE_URL_KEY =
  /(?:secret|password|token|credential|api.?key|cookie|private.?key|auth|signature|sig)/i;
const MAX_DEPTH = 32;
const format = (value: unknown) =>
  value == null ? "—" : typeof value === "string" ? value : JSON.stringify(value);
const present = (value: unknown) => value != null && value !== "";
const unsafeString = (value: string, depth = 0): boolean => {
  if (depth > MAX_DEPTH || value.length > 262144) return true;
  const candidate = value.trim();
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) return true;
    for (const key of parsed.searchParams.keys()) if (SENSITIVE_URL_KEY.test(key)) return true;
    if (parsed.hash) {
      const fragment = parsed.hash.slice(1);
      for (const part of fragment.split(/[&;]/)) {
        const key = part.split("=", 1)[0] ?? "";
        try {
          if (SENSITIVE_URL_KEY.test(decodeURIComponent(key.replace(/\+/g, " ")))) return true;
        } catch {
          if (SENSITIVE_URL_KEY.test(key)) return true;
        }
      }
    }
  } catch {
    /* ordinary text or JSON is handled below */
  }
  try {
    const parsed: unknown = JSON.parse(candidate);
    return parsed !== null && typeof parsed === "object" && containsSecret(parsed, depth + 1);
  } catch {
    return false;
  }
};
const containsSecret = (value: unknown, depth = 0): boolean =>
  depth > MAX_DEPTH
    ? true
    : typeof value === "string"
      ? unsafeString(value, depth + 1)
      : Array.isArray(value)
        ? value.some((child) => containsSecret(child, depth + 1))
        : value !== null && typeof value === "object"
          ? Object.entries(value as Record<string, unknown>).some(
              ([key, child]) => SECRET.test(key) || containsSecret(child, depth + 1)
            )
          : false;

/** A field without a label reads as words, not a code path: "audioPolicy.target.codec" becomes "Audio policy › Target › Codec"; list positions read as "#2". */
export function readablePath(path: readonly string[]): string {
  return path
    .map((part) => (/^\d+$/.test(part) ? `#${Number(part) + 1}` : part.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/^./, (c) => c.toUpperCase())))
    .join(" › ");
}

/** Recursively compares plain settings data and never returns a value under a secret path. */
export function settingsChangeReview(
  before: object,
  after: object,
  labels: Record<string, string> = {}
): SettingsChange[] {
  const changes: SettingsChange[] = [];
  const visit = (
    oldValue: unknown,
    newValue: unknown,
    path: string[],
    secretAncestor = false,
    depth = 0
  ): void => {
    if (depth > MAX_DEPTH) {
      changes.push({
        field: labels[path.join(".")] ?? readablePath(path),
        oldValue: present(oldValue) ? "••••" : "—",
        newValue: present(newValue) ? "••••" : "—",
      });
      return;
    }
    if (Object.is(oldValue, newValue)) return;
    const key = path.at(-1) ?? "";
    const secret = secretAncestor || SECRET.test(key);
    if (
      secret ||
      (typeof oldValue === "string" && unsafeString(oldValue)) ||
      (typeof newValue === "string" && unsafeString(newValue))
    ) {
      changes.push({
        field: labels[path.join(".")] ?? labels[key] ?? readablePath(path),
        oldValue: present(oldValue) ? "••••" : "—",
        newValue: present(newValue) ? "••••" : "—",
      });
      return;
    }
    if (Array.isArray(oldValue) || Array.isArray(newValue)) {
      const mask = containsSecret(oldValue) || containsSecret(newValue);
      changes.push({
        field: labels[path.join(".")] ?? labels[key] ?? readablePath(path),
        oldValue: mask ? (present(oldValue) ? "••••" : "—") : format(oldValue),
        newValue: mask ? (present(newValue) ? "••••" : "—") : format(newValue),
      });
      return;
    }
    const oldObject =
      oldValue !== null && typeof oldValue === "object"
        ? (oldValue as Record<string, unknown>)
        : null;
    const newObject =
      newValue !== null && typeof newValue === "object"
        ? (newValue as Record<string, unknown>)
        : null;
    if (oldObject || newObject) {
      for (const child of new Set([
        ...Object.keys(oldObject ?? {}),
        ...Object.keys(newObject ?? {}),
      ]))
        visit(oldObject?.[child], newObject?.[child], [...path, child], secret, depth + 1);
      return;
    }
    changes.push({
      field: labels[path.join(".")] ?? labels[key] ?? readablePath(path),
      oldValue: format(oldValue),
      newValue: format(newValue),
    });
  };
  visit(before, after, []);
  return changes;
}

export function reviewRevision(value: unknown): string {
  return JSON.stringify(value);
}
