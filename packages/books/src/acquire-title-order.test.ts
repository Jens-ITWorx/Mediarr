import { describe, expect, it } from "vitest";
import { parseRelease, type DecisionTarget } from "@mediarr/release-engine";
import { bookFormatMatcher } from "./acquire.js";

const title = "Alice's Adventures in Wonderland";
const target: DecisionTarget = { resourceRef: "book-work:fixture", domain: "book", title };

function match(raw: string, aliases: string[] = []) {
  return bookFormatMatcher({ title, author: "Lewis Carroll", desiredFormat: "epub", aliases })
    .matchIdentity(parseRelease(raw), raw, target);
}

describe("canonical Book title and author order", () => {
  it("accepts the real Internet Archive title-author release", () => {
    expect(match("Alice's Adventures In Wonderland - Lewis Carroll")).toMatchObject({
      ok: true,
      evidence: { parsedAuthor: "Lewis Carroll", parsedTitle: "Alice's Adventures In Wonderland" },
    });
  });

  it("uses an exact known title alias to identify title-author order", () => {
    expect(match("Alice in Wonderland - Lewis Carroll [EPUB]", ["Alice in Wonderland"]))
      .toMatchObject({ ok: true });
  });

  it.each([
    "Alice's Adventures in Wonderland - Other Writer [EPUB]",
    "Another Book - Lewis Carroll [EPUB]",
    "Alice's Adventures in Wonderland - Lewis Carroll Junior [EPUB]",
    "Alice's Adventures in Wonderland - Series 1 - Lewis Carroll [EPUB]",
  ])("does not infer reversed identities for ambiguous or conflicting %s", (raw) => {
    expect(match(raw)).toMatchObject({ ok: false });
  });

  it("keeps the desired format guard for a correctly identified reversed release", () => {
    expect(match("Alice's Adventures in Wonderland - Lewis Carroll [PDF]"))
      .toMatchObject({ ok: false });
  });

  it("keeps conventional author-title matching", () => {
    expect(match("Lewis Carroll - Alice's Adventures in Wonderland [EPUB]"))
      .toMatchObject({ ok: true });
  });

  it("keeps conflicting ISBN evidence refused when names identify reversed order", () => {
    const raw = "Dune - Frank Herbert [EPUB ISBN 9780306406157]";
    expect(bookFormatMatcher({
      title: "Dune", author: "Frank Herbert", desiredFormat: "epub", isbn: "9780441013593",
    }).matchIdentity(parseRelease(raw), raw, { ...target, title: "Dune" }))
      .toMatchObject({ ok: false });
  });
});
