import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";

/**
 * One view-state value kept in the URL search (master TODO 328), so a filter or tab survives
 * reload, Back/Forward and sharing. Writes go through the router with `replace`, so typing does
 * not flood history and the router's own history restore stays authoritative. The default value
 * is omitted from the URL. Values outside `allowed` (when given) read as the default.
 */
export function useUrlParam<T extends string>(
  key: string,
  fallback: T,
  allowed?: readonly T[]
): [T, (next: T) => void] {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const navigate = useNavigate();
  const raw = search[key];
  const text = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : null;
  const value = (
    text !== null &&
    text.length <= 200 &&
    (!allowed || (allowed as readonly string[]).includes(text))
      ? text
      : fallback
  ) as T;
  const set = useCallback(
    (next: T) => {
      void navigate({
        to: ".",
        search: (prev: Record<string, unknown>) => {
          const out = { ...prev };
          if (!next || next === fallback) delete out[key];
          else out[key] = next;
          return out;
        },
        replace: true,
      });
    },
    [navigate, key, fallback]
  );
  return [value, set];
}

/** Parses a non-negative page index from URL text, falling back to 0. */
export function pageIndex(value: string): number {
  const page = Number(value);
  return Number.isSafeInteger(page) && page >= 0 && page < 100_000 ? page : 0;
}

/**
 * Free text kept in the URL: the input stays responsive locally and the URL follows after a short
 * pause; Back/Forward to another value replaces the local text.
 */
export function useUrlTextParam(key: string, delayMs = 300): [string, (next: string) => void] {
  const [urlValue, setUrlValue] = useUrlParam<string>(key, "");
  const [typed, setTyped] = useState(urlValue);
  const lastWritten = useRef(urlValue);
  useEffect(() => {
    if (urlValue !== lastWritten.current) {
      lastWritten.current = urlValue;
      setTyped(urlValue);
    }
  }, [urlValue]);
  useEffect(() => {
    if (typed === lastWritten.current) return;
    const timer = setTimeout(() => {
      lastWritten.current = typed;
      setUrlValue(typed);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [typed, delayMs, setUrlValue]);
  return [typed, setTyped];
}
