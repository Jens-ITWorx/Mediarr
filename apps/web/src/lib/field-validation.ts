import { t } from "../i18n/messages.js";

/**
 * ST010 — field checks that run when a field is left, so the text appears under that field instead
 * of in a list after Save. Each returns the message to show, or null when the value is fine. An
 * empty optional field is always fine; the server stays the authority on save.
 */
export function urlFieldError(value: string, required = false): string | null {
  const text = value.trim();
  if (!text) return required ? t("fieldCheck.required") : null;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? null : t("fieldCheck.url");
  } catch {
    return t("fieldCheck.url");
  }
}

export function integerFieldError(value: string, bounds: { min?: number; max?: number; required?: boolean } = {}): string | null {
  const text = value.trim();
  if (!text) return bounds.required ? t("fieldCheck.required") : null;
  const number = Number(text);
  if (!Number.isInteger(number)) return t("fieldCheck.integer");
  if (bounds.min !== undefined && number < bounds.min)
    return bounds.max !== undefined ? t("fieldCheck.between", { min: bounds.min, max: bounds.max }) : t("fieldCheck.atLeast", { min: bounds.min });
  if (bounds.max !== undefined && number > bounds.max)
    return bounds.min !== undefined ? t("fieldCheck.between", { min: bounds.min, max: bounds.max }) : t("fieldCheck.atMost", { max: bounds.max });
  return null;
}

export function numberFieldError(value: string, bounds: { min?: number } = {}): string | null {
  const text = value.trim();
  if (!text) return null;
  const number = Number(text);
  if (!Number.isFinite(number)) return t("fieldCheck.number");
  if (bounds.min !== undefined && number < bounds.min) return t("fieldCheck.atLeast", { min: bounds.min });
  return null;
}

export function portFieldError(value: string): string | null {
  return integerFieldError(value, { min: 1, max: 65_535, required: true });
}

/** An absolute folder as Mediarr sees it: `/data/x` or `D:\x`. */
export function pathFieldError(value: string, required = false): string | null {
  const text = value.trim();
  if (!text) return required ? t("fieldCheck.required") : null;
  return /^(\/|[A-Za-z]:[\\/])/.test(text) ? null : t("fieldCheck.absolutePath");
}

/** Host name or IP without scheme, port or path. */
export function hostFieldError(value: string): string | null {
  const text = value.trim();
  if (!text) return t("fieldCheck.required");
  if (/^[a-z]+:\/\//i.test(text)) return t("fieldCheck.hostScheme");
  if (/^[^:]+:\d+$/.test(text)) return t("fieldCheck.hostPort");
  return /[/\s?#@]/.test(text) ? t("fieldCheck.host") : null;
}
