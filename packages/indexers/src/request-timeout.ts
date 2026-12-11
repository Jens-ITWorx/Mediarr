import type { HttpRequester } from "@mediarr/networking";

export const INDEXER_REQUEST_TIMEOUT_SETTING = "mediarrRequestTimeoutMs";

/** Invalid legacy settings never expand the default request budget. API writes validate them. */
export function configuredIndexerRequestTimeout(settings: string): number | null {
  try {
    const value = (JSON.parse(settings) as Record<string, unknown> | null)?.[INDEXER_REQUEST_TIMEOUT_SETTING];
    if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
    const milliseconds = Number(value);
    return Number.isInteger(milliseconds) && milliseconds >= 1000 && milliseconds <= 120_000
      ? milliseconds : null;
  } catch {
    return null;
  }
}

/** Keep caller cancellation and any stricter per-request bound across real protocol clients. */
export function withIndexerRequestTimeout(http: HttpRequester, settings: string): HttpRequester {
  const timeout = configuredIndexerRequestTimeout(settings);
  if (timeout === null) return http;
  return {
    request: (url, options) => http.request(url, {
      ...options, timeoutMs: Math.min(timeout, options?.timeoutMs ?? timeout),
    }),
    ...(http.downloadToFile ? {
      downloadToFile: (url, destination, options) => http.downloadToFile!(url, destination, {
        ...options, timeoutMs: Math.min(timeout, options?.timeoutMs ?? timeout),
      }),
    } : {}),
  };
}
