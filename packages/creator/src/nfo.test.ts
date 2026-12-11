import { describe, expect, it } from "vitest";
import { creatorNfo } from "./pipeline.js";

describe("creator NFO", () => {
  it("writes an escaped episode NFO media servers can read", () => {
    const nfo = creatorNfo({
      title: 'Build <a> "NAS" & more',
      creator: "Home & Lab",
      description: "Line one\u0007\nLine two",
      publishedAt: "2026-03-04T10:00:00Z",
      durationSeconds: 1830,
      provider: "youtube",
      providerMediaId: "abc123",
      url: "https://www.youtube.com/watch?v=abc123",
    });
    expect(nfo).toContain("<title>Build &lt;a&gt; &quot;NAS&quot; &amp; more</title>");
    expect(nfo).toContain("<showtitle>Home &amp; Lab</showtitle>");
    expect(nfo).toContain("<aired>2026-03-04</aired>");
    expect(nfo).toContain("<runtime>31</runtime>");
    expect(nfo).toContain('<uniqueid type="youtube" default="true">abc123</uniqueid>');
    expect(nfo).not.toContain("\u0007");
    expect(nfo.startsWith("<?xml")).toBe(true);
  });

  it("omits fields that are unknown", () => {
    const nfo = creatorNfo({
      title: "T",
      creator: null,
      description: null,
      publishedAt: null,
      durationSeconds: null,
      provider: "youtube",
      providerMediaId: "x",
      url: "https://example.invalid/x",
    });
    expect(nfo).not.toContain("<plot>");
    expect(nfo).not.toContain("<aired>");
    expect(nfo).not.toContain("<showtitle>");
  });
});
