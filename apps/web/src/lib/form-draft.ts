import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

/**
 * MA019: unsaved input in a form survives the phone dropping the PWA from memory. The draft lives
 * in sessionStorage (this tab only), never holds a secret field, expires after two hours, and is
 * removed as soon as the form closes normally (saved, cancelled, navigated away). Only a page that
 * was discarded or reloaded without closing the form finds it again.
 */
interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PREFIX = "mediarr.form-draft.";
export const DRAFT_TTL_MS = 2 * 60 * 60 * 1000;
const SECRET = /pass(word)?|secret|token|api.?key|credential/i;

function sessionStore(): KeyValueStore | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The fields that may be kept: everything except secrets and the caller's own exclusions. */
export function draftFields<T extends object>(value: T, omit: readonly string[] = []): Partial<T> {
  const kept: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (omit.includes(key) || SECRET.test(key)) continue;
    kept[key] = field;
  }
  return kept as Partial<T>;
}

export function writeFormDraft<T extends object>(
  key: string,
  value: T,
  omit: readonly string[] = [],
  now = Date.now(),
  store: KeyValueStore | null = sessionStore()
): void {
  try {
    store?.setItem(PREFIX + key, JSON.stringify({ v: 1, at: now, fields: draftFields(value, omit) }));
  } catch {
    /* storage full or unavailable: the form simply starts fresh after a reload */
  }
}

export function clearFormDraft(key: string, store: KeyValueStore | null = sessionStore()): void {
  try {
    store?.removeItem(PREFIX + key);
  } catch {
    /* nothing to clear */
  }
}

/** The kept fields of a fresh draft whose types match the form's own, or null. */
export function readFormDraft<T extends object>(
  key: string,
  base: T,
  now = Date.now(),
  store: KeyValueStore | null = sessionStore()
): Partial<T> | null {
  try {
    const raw = store?.getItem(PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { v?: unknown; at?: unknown; fields?: unknown };
    if (parsed.v !== 1 || typeof parsed.at !== "number" || now - parsed.at > DRAFT_TTL_MS || now < parsed.at) {
      store?.removeItem(PREFIX + key);
      return null;
    }
    if (!parsed.fields || typeof parsed.fields !== "object") return null;
    const restored: Record<string, unknown> = {};
    const template = base as Record<string, unknown>;
    for (const [field, value] of Object.entries(parsed.fields as Record<string, unknown>)) {
      if (!(field in template) || SECRET.test(field)) continue;
      const expected = template[field];
      const sameShape =
        Array.isArray(expected) ? Array.isArray(value) : typeof value === typeof expected && value !== null;
      if (sameShape) restored[field] = value;
    }
    return Object.keys(restored).length > 0 ? (restored as Partial<T>) : null;
  } catch {
    return null;
  }
}

/** useState for a form object whose unsaved, non-secret fields survive a discarded page. */
export function useSessionDraft<T extends object>(
  key: string,
  initial: () => T,
  omit: readonly string[] = []
): [T, Dispatch<SetStateAction<T>>, boolean] {
  const baseline = useRef<string | null>(null);
  const [state] = useState(() => {
    const base = initial();
    baseline.current = JSON.stringify(draftFields(base, omit));
    const draft = readFormDraft(key, base);
    return { value: draft ? { ...base, ...draft } : base, restored: draft !== null };
  });
  const [value, setValue] = useState<T>(state.value);
  useEffect(() => {
    if (JSON.stringify(draftFields(value, omit)) === baseline.current) clearFormDraft(key);
    else writeFormDraft(key, value, omit);
  }, [key, value]);
  // closing the form normally forgets the draft; a discarded page never runs this
  useEffect(() => () => clearFormDraft(key), [key]);
  return [value, setValue, state.restored];
}
