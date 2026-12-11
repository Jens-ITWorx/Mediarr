/**
 * SN084: a long form (an indexer, a profile, a setting) that is being edited when the session
 * expires keeps its draft in this browser, WITHOUT secret fields, and offers it back after signing
 * in again on the same page. Only forms that are marked dirty (an unsaved-changes bar is showing)
 * are kept. Nothing is ever submitted automatically: restoring only fills the fields back in.
 */
export const DRAFT_TTL_MS = 24 * 60 * 60_000;
const KEY = "mediarr.expiryDrafts";
const MAX_FIELDS = 200;
const MAX_VALUE = 20_000;

export interface DraftField {
  key: string;
  value?: string;
  checked?: boolean;
}

export interface ExpiryDraft {
  path: string;
  at: number;
  fields: DraftField[];
}

interface FieldLike {
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
  dataset?: Record<string, string | undefined>;
}

const SECRET_NAME = /pass(word)?|secret|token|api[-_ ]?key|apikey|credential|private|cookie|session|otp|totp|mfa|bootstrap/i;

/** A field whose value must never be written to browser storage. */
export function isSecretField(field: FieldLike): boolean {
  const type = (field.type ?? "").toLowerCase();
  if (type === "password" || type === "file" || type === "hidden") return true;
  const autocomplete = (field.autocomplete ?? "").toLowerCase();
  if (/password|one-time-code|cc-/.test(autocomplete)) return true;
  if (field.dataset?.secret !== undefined) return true;
  return SECRET_NAME.test(`${field.name ?? ""} ${field.id ?? ""}`);
}

/** How a field is found again after the page renders anew: its id, else its name. */
export function fieldKey(field: FieldLike): string | null {
  if (field.id && !/^(:|«|r\d)/.test(field.id)) return `id:${field.id}`;
  if (field.name) return `name:${field.name}`;
  return null;
}

function readAll(): ExpiryDraft[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(value) ? (value as ExpiryDraft[]).filter((d) => d && typeof d.path === "string" && Array.isArray(d.fields) && typeof d.at === "number") : [];
  } catch {
    return [];
  }
}

function writeAll(drafts: ExpiryDraft[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(drafts.slice(-5)));
  } catch {
    /* private mode: nothing is kept */
  }
}

/** The kept draft for a page, when it is younger than a day. */
export function draftFor(drafts: readonly ExpiryDraft[], path: string, now: number = Date.now()): ExpiryDraft | null {
  return drafts.filter((draft) => draft.path === path && now - draft.at < DRAFT_TTL_MS).at(-1) ?? null;
}

export function readDraft(path: string): ExpiryDraft | null {
  return draftFor(readAll(), path);
}

export function discardDraft(path: string): void {
  writeAll(readAll().filter((draft) => draft.path !== path));
}

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** Capture the non-secret fields of every form with unsaved changes; returns the number kept. */
export function captureExpiryDrafts(doc: Document = document, path: string = window.location.pathname): number {
  const forms = new Set<Element>();
  for (const bar of Array.from(doc.querySelectorAll('[data-dirty-form="true"]'))) {
    const scope = bar.closest("form") ?? bar.closest("section") ?? bar.parentElement;
    if (scope) forms.add(scope);
  }
  const fields: DraftField[] = [];
  for (const scope of forms) {
    for (const el of Array.from(scope.querySelectorAll<Field>("input, textarea, select"))) {
      if (fields.length >= MAX_FIELDS) break;
      const info: FieldLike = { type: (el as HTMLInputElement).type, name: el.name, id: el.id, autocomplete: el.autocomplete, dataset: { ...el.dataset } };
      if (isSecretField(info) || el.disabled) continue;
      const key = fieldKey(info);
      if (!key) continue;
      const type = (el as HTMLInputElement).type;
      if (type === "checkbox" || type === "radio") fields.push({ key: type === "radio" ? `${key}=${(el as HTMLInputElement).value}` : key, checked: (el as HTMLInputElement).checked });
      else if (el.value.length <= MAX_VALUE) fields.push({ key, value: el.value });
    }
  }
  if (fields.length === 0) return 0;
  writeAll([...readAll().filter((draft) => draft.path !== path), { path, at: Date.now(), fields }]);
  return fields.length;
}

function setNative(el: Field, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Fill the kept values back in (never submits); returns how many fields were found and filled. */
export function restoreExpiryDraft(draft: ExpiryDraft, doc: Document = document): number {
  let restored = 0;
  for (const field of draft.fields) {
    const [base, radioValue] = field.key.split("=", 2) as [string, string | undefined];
    const [kind, ...rest] = base.split(":");
    const ident = rest.join(":");
    const candidates = kind === "id" ? [doc.getElementById(ident)].filter(Boolean) : Array.from(doc.getElementsByName(ident));
    const el = (radioValue !== undefined ? candidates.find((c) => (c as HTMLInputElement).value === radioValue) : candidates[0]) as Field | undefined;
    if (!el || !("value" in el)) continue;
    const info: FieldLike = { type: (el as HTMLInputElement).type, name: el.name, id: el.id, autocomplete: el.autocomplete };
    if (isSecretField(info)) continue;
    if (field.checked !== undefined) {
      const input = el as HTMLInputElement;
      if (input.checked !== field.checked) input.click();
      restored++;
    } else if (field.value !== undefined) {
      setNative(el, field.value);
      restored++;
    }
  }
  return restored;
}
