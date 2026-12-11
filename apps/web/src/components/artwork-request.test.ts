import { describe, expect, it } from "vitest";
import {
  createArtworkRequestState,
  createArtworkRetryToken,
  reduceArtworkRequest,
  withArtworkRetryToken,
} from "./artwork-request.js";

describe("artwork request recovery state", () => {
  it("clears a failed URL when the artwork source changes and ignores stale failures", () => {
    const failed = reduceArtworkRequest(createArtworkRequestState("/artwork/old"), {
      type: "image-error",
      source: "/artwork/old",
      revision: 0,
    });

    const changed = reduceArtworkRequest(failed, {
      type: "source-change",
      source: "/artwork/new",
    });

    expect(changed).toEqual({
      source: "/artwork/new",
      failed: false,
      revision: 1,
      retryToken: null,
    });
    expect(
      reduceArtworkRequest(changed, {
        type: "image-error",
        source: "/artwork/old",
        revision: 0,
      })
    ).toEqual(changed);
  });

  it("ignores stale source A errors after ABA but accepts errors for current A revision", () => {
    const sourceA = createArtworkRequestState("/artwork/a");
    const sourceB = reduceArtworkRequest(sourceA, {
      type: "source-change",
      source: "/artwork/b",
    });
    const returnedToA = reduceArtworkRequest(sourceB, {
      type: "source-change",
      source: "/artwork/a",
    });

    const afterStaleError = reduceArtworkRequest(returnedToA, {
      type: "image-error",
      source: "/artwork/a",
      revision: 0,
    });
    const afterCurrentError = reduceArtworkRequest(afterStaleError, {
      type: "image-error",
      source: "/artwork/a",
      revision: returnedToA.revision,
    });

    expect(afterStaleError.failed).toBe(false);
    expect(returnedToA.revision).toBe(2);
    expect(afterStaleError).toBe(returnedToA);
    expect(afterCurrentError.failed).toBe(true);
  });

  it("retries only a failed active URL with a fresh image revision", () => {
    const initial = createArtworkRequestState("/artwork/cover");
    const failed = reduceArtworkRequest(initial, {
      type: "image-error",
      source: "/artwork/cover",
      revision: 0,
    });

    expect(
      reduceArtworkRequest(initial, {
        type: "retry",
        source: "/artwork/cover",
        revision: 0,
        retryToken: "ignored-attempt",
      })
    ).toBe(initial);
    expect(
      reduceArtworkRequest(failed, {
        type: "retry",
        source: "/artwork/other",
        revision: 0,
        retryToken: "ignored-attempt",
      })
    ).toBe(failed);
    const retried = reduceArtworkRequest(failed, {
      type: "retry",
      source: "/artwork/cover",
      revision: 0,
      retryToken: "first-attempt",
    });
    expect(retried).toEqual({
      source: "/artwork/cover",
      failed: false,
      revision: 1,
      retryToken: "first-attempt",
    });
    expect(
      reduceArtworkRequest(retried, {
        type: "image-error",
        source: "/artwork/cover",
        revision: 0,
      })
    ).toBe(retried);

    const failedAgain = reduceArtworkRequest(retried, {
      type: "image-error",
      source: "/artwork/cover",
      revision: 1,
    });
    const retriedAgain = reduceArtworkRequest(failedAgain, {
      type: "retry",
      source: "/artwork/cover",
      revision: 1,
      retryToken: "second-attempt",
    });
    expect(retriedAgain.retryToken).toBe("second-attempt");
    expect(retriedAgain.retryToken).not.toBe(retried.retryToken);
    expect(
      reduceArtworkRequest(retriedAgain, {
        type: "image-error",
        source: "/artwork/cover",
        revision: 1,
      })
    ).toBe(retriedAgain);

    const changedSource = reduceArtworkRequest(retriedAgain, {
      type: "source-change",
      source: "/artwork/new-cover",
    });
    expect(changedSource).toEqual({
      source: "/artwork/new-cover",
      failed: false,
      revision: 3,
      retryToken: null,
    });
    expect(
      reduceArtworkRequest(changedSource, {
        type: "retry",
        source: "/artwork/cover",
        revision: 1,
        retryToken: "stale-attempt",
      })
    ).toBe(changedSource);
  });
});

describe("artwork retry URL", () => {
  const baseUrl = "https://mediarr.example:8443/app/";

  it("adds a retry token to same-origin poster and backdrop routes, preserving query and hash", () => {
    expect(
      withArtworkRetryToken("/api/v1/artwork/poster/movie-1?size=small#cover", "retry 1", baseUrl)
    ).toBe("/api/v1/artwork/poster/movie-1?size=small&__artwork_retry=retry%201#cover");
    expect(
      withArtworkRetryToken(
        "https://mediarr.example:8443/api/v1/artwork/backdrop/series-2",
        "r2",
        baseUrl
      )
    ).toBe("https://mediarr.example:8443/api/v1/artwork/backdrop/series-2?__artwork_retry=r2");
    expect(withArtworkRetryToken("/api/v1/artwork/poster/movie-1?#cover", "r3", baseUrl)).toBe(
      "/api/v1/artwork/poster/movie-1?__artwork_retry=r3#cover"
    );
    expect(
      withArtworkRetryToken(
        "/api/v1/artwork/poster/movie-1?size=small&__artwork_retry=old#cover",
        "new",
        baseUrl
      )
    ).toBe("/api/v1/artwork/poster/movie-1?size=small&__artwork_retry=new#cover");
  });

  it("leaves external, signed, unrelated, and data URLs unchanged", () => {
    const untouched = [
      "https://cdn.example/api/v1/artwork/poster/movie-1?signature=abc",
      "/api/v1/artwork/poster/movie-1?X-Amz-Signature=abc",
      "/api/v1/artwork/search/opaque-token",
      "/api/v1/artwork/poster/movie-1/thumbnail",
      "data:image/png;base64,Zm9v",
    ];
    for (const source of untouched) {
      expect(withArtworkRetryToken(source, "retry-1", baseUrl)).toBe(source);
    }
  });

  it("generates a distinct cache key for each explicit retry", () => {
    expect(createArtworkRetryToken()).not.toBe(createArtworkRetryToken());
  });
});
