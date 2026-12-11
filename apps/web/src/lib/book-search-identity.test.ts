import { describe, expect, it } from "vitest";
import { isCurrentNewBookSearchChoice, resolveBookSearchIdentity } from "./book-search-identity.js";

const validWorkId = "10000000-0000-4000-8000-000000000001";

describe("Book search identity", () => {
  it("accepts only the explicit new, existing, and conflict result shapes", () => {
    expect(resolveBookSearchIdentity({ identityState: "new", workId: null })).toEqual({
      kind: "new",
    });
    expect(resolveBookSearchIdentity({ identityState: "existing", workId: validWorkId })).toEqual({
      kind: "existing",
      workId: validWorkId,
    });
    expect(resolveBookSearchIdentity({ identityState: "conflict", workId: null })).toEqual({
      kind: "conflict",
    });
  });

  it("closes unknown, missing, malformed, and mismatched identity results", () => {
    for (const result of [
      { workId: null },
      { identityState: "future-state", workId: null },
      { identityState: "new", workId: validWorkId },
      { identityState: "conflict", workId: validWorkId },
      { identityState: "existing", workId: "not-a-work-id" },
      { identityState: "existing", workId: ` ${validWorkId}` },
      null,
    ]) {
      expect(resolveBookSearchIdentity(result)).toEqual({ kind: "unavailable" });
    }
  });

  it("rejects a detached or changed choice when Add rechecks current search identity", () => {
    const selected = { olid: "OL123W", identityState: "new", workId: null };
    expect(isCurrentNewBookSearchChoice(selected, { ...selected })).toBe(true);
    expect(isCurrentNewBookSearchChoice(selected, { ...selected, identityState: "conflict" })).toBe(
      false
    );
    expect(isCurrentNewBookSearchChoice(selected, { ...selected, workId: validWorkId })).toBe(
      false
    );
    expect(isCurrentNewBookSearchChoice(selected, { ...selected, olid: "OL999W" })).toBe(false);
    expect(isCurrentNewBookSearchChoice(selected, null)).toBe(false);
  });
});
