import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("media detail conformance", () => {
  it("routes book, audiobook and creator-media details through dedicated chunks", () => {
    const source = read("./main.tsx");

    expect(source).toContain('import("./pages/BookDetailPage.js")');
    expect(source).toContain('import("./pages/AudiobookDetailPage.js")');
    expect(source).toContain('import("./pages/CreatorMediaDetailPage.js")');
    expect(source).not.toContain(
      'const BookDetailPage = page(() => import("./pages/BooksPage.js"), "BookDetailPage")'
    );
    expect(source).not.toContain(
      '() => import("./pages/AudiobooksPage.js"),\n  "AudiobookDetailPage"'
    );
    expect(source).not.toContain(
      '() => import("./pages/CreatorMediaPage.js"),\n  "CreatorMediaDetailPage"'
    );
  });

  it.each([
    "./pages/BookDetailPage.tsx",
    "./pages/AudiobookDetailPage.tsx",
    "./pages/CreatorMediaDetailPage.tsx",
  ])("keeps %s on the fluid media-detail contract", (path) => {
    const source = read(path);

    expect(source).toContain("DetailHero");
    expect(source).toContain('className="px-4 pb-16 md:px-5"');
    expect(source).not.toContain("max-w-6xl");
  });
});
