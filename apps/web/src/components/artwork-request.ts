import { useEffect, useReducer, useRef } from "react";

export type ArtworkRequestState = {
  source: string | null;
  failed: boolean;
  revision: number;
  retryToken: string | null;
};

export type ArtworkRequestAction =
  | { type: "source-change"; source: string | null }
  | { type: "image-error"; source: string; revision: number }
  | { type: "retry"; source: string; revision: number; retryToken: string };

const artworkRetryParameter = "__artwork_retry";
const signedQueryParameters = new Set([
  "access_token",
  "auth_key",
  "awsaccesskeyid",
  "expires",
  "jwt",
  "key-pair-id",
  "policy",
  "sig",
  "signature",
  "token",
]);
let retryTokenSequence = 0;

/** Adds a cache key only to the app's session-authenticated artwork endpoint. */
export function withArtworkRetryToken(
  source: string | null,
  retryToken: string | null,
  baseUrl: string
): string | null {
  if (!source || !retryToken) return source;

  let appUrl: URL;
  let artworkUrl: URL;
  try {
    appUrl = new URL(baseUrl);
    artworkUrl = new URL(source, appUrl);
  } catch {
    return source;
  }

  if (
    artworkUrl.origin !== appUrl.origin ||
    artworkUrl.username !== "" ||
    artworkUrl.password !== "" ||
    !/^\/api\/v1\/artwork\/(?:poster|backdrop)\/[^/]+$/.test(artworkUrl.pathname)
  ) {
    return source;
  }

  const queryParameters = [...artworkUrl.searchParams.keys()].map((key) => key.toLowerCase());
  if (
    queryParameters.some(
      (key) =>
        signedQueryParameters.has(key) || key.startsWith("x-amz-") || key.startsWith("x-goog-")
    )
  ) {
    return source;
  }

  const hashIndex = source.indexOf("#");
  const beforeHash = hashIndex < 0 ? source : source.slice(0, hashIndex);
  const hash = hashIndex < 0 ? "" : source.slice(hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const existingQuery = queryIndex < 0 ? null : beforeHash.slice(queryIndex + 1);
  const separator =
    existingQuery === null ? "?" : existingQuery === "" || existingQuery.endsWith("&") ? "" : "&";
  const retryParameter = `${artworkRetryParameter}=${encodeURIComponent(retryToken)}`;
  if (
    existingQuery !== null &&
    existingQuery.split("&").some((part) => {
      const rawKey = part.split("=", 1)[0] ?? "";
      try {
        return decodeURIComponent(rawKey.replaceAll("+", " ")) === artworkRetryParameter;
      } catch {
        return false;
      }
    })
  ) {
    const queryParts = existingQuery.split("&").filter((part) => {
      const rawKey = part.split("=", 1)[0] ?? "";
      try {
        return decodeURIComponent(rawKey.replaceAll("+", " ")) !== artworkRetryParameter;
      } catch {
        return true;
      }
    });
    const preservedQuery = queryParts.join("&");
    const nextSeparator = preservedQuery === "" || preservedQuery.endsWith("&") ? "" : "&";
    return `${beforeHash.slice(0, queryIndex + 1)}${preservedQuery}${nextSeparator}${retryParameter}${hash}`;
  }

  return `${beforeHash}${separator}${retryParameter}${hash}`;
}

/** Retry tokens are cache keys, not credentials; sequence keeps same-tick retries distinct. */
export function createArtworkRetryToken(): string {
  retryTokenSequence += 1;
  return `${Date.now().toString(36)}-${retryTokenSequence.toString(36)}`;
}

export function createArtworkRequestState(source: string | null): ArtworkRequestState {
  return { source, failed: false, revision: 0, retryToken: null };
}

function artworkRequestForSource(
  state: ArtworkRequestState,
  source: string | null
): ArtworkRequestState {
  if (state.source === source) return state;
  return {
    source,
    failed: false,
    revision: state.revision + 1,
    retryToken: null,
  };
}

export function reduceArtworkRequest(
  state: ArtworkRequestState,
  action: ArtworkRequestAction
): ArtworkRequestState {
  switch (action.type) {
    case "source-change":
      return artworkRequestForSource(state, action.source);
    case "image-error":
      if (state.source !== action.source || state.revision !== action.revision || state.failed) {
        return state;
      }
      return { ...state, failed: true };
    case "retry":
      if (state.source !== action.source || state.revision !== action.revision || !state.failed) {
        return state;
      }
      return {
        ...state,
        failed: false,
        revision: state.revision + 1,
        retryToken: action.retryToken,
      };
  }
}

/** Tracks failure for one artwork URL and remounts its image when the operator retries it. */
export function useArtworkRequest(source?: string | null) {
  const currentSource = source || null;
  const [request, dispatch] = useReducer(
    reduceArtworkRequest,
    currentSource,
    createArtworkRequestState
  );
  const observedSource = useRef(currentSource);

  useEffect(() => {
    if (observedSource.current === currentSource) return;
    observedSource.current = currentSource;
    dispatch({ type: "source-change", source: currentSource });
  }, [currentSource]);

  const visibleRequest = artworkRequestForSource(request, currentSource);
  const hasSource = currentSource !== null;
  const baseUrl = typeof window === "undefined" ? "http://localhost" : window.location.origin;

  return {
    failed: hasSource && visibleRequest.failed,
    imageKey: `${currentSource ?? ""}:${visibleRequest.revision}`,
    imageSrc: withArtworkRetryToken(currentSource, visibleRequest.retryToken, baseUrl),
    markFailed: () => {
      if (currentSource) {
        dispatch({ type: "image-error", source: currentSource, revision: visibleRequest.revision });
      }
    },
    retry: () => {
      if (currentSource) {
        dispatch({
          type: "retry",
          source: currentSource,
          revision: visibleRequest.revision,
          retryToken: createArtworkRetryToken(),
        });
      }
    },
  };
}
