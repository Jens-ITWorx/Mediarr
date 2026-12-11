import { describe, expect, it } from "vitest";
import { parseFeedChapters, transcriptKind, transcriptText } from "./services/podcastFeedExtras.js";

describe("OM088 feed chapters and transcripts", () => {
  it("reads podcast namespace chapters in order and skips hidden or broken ones", () => {
    const raw = JSON.stringify({
      version: "1.2.0",
      chapters: [
        { startTime: 125.7, title: "  News  " },
        { startTime: 0, title: "Intro" },
        { startTime: 300, title: "Ad", toc: false },
        { startTime: "x", title: "Broken" },
        { startTime: 400 },
      ],
    });
    expect(parseFeedChapters(raw)).toEqual([
      { startSeconds: 0, title: "Intro" },
      { startSeconds: 125, title: "News" },
    ]);
    expect(parseFeedChapters("not json")).toBeNull();
    expect(parseFeedChapters("{}")).toBeNull();
  });

  it("recognises transcript formats by type or extension", () => {
    expect(transcriptKind("text/vtt; charset=utf-8", "https://x/t")).toBe("vtt");
    expect(transcriptKind(null, "https://x/t.srt")).toBe("srt");
    expect(transcriptKind("application/json", "https://x/t")).toBe("json");
    expect(transcriptKind("text/html", "https://x/t")).toBe("html");
    expect(transcriptKind("application/octet-stream", "https://x/t.bin")).toBeNull();
  });

  it("turns VTT, SRT, JSON and HTML into plain readable text", () => {
    expect(transcriptText("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n<v Ann>Hello</v>\n\n00:00:02.000 --> 00:00:03.000\nHello\nWorld\n", "vtt")).toBe("Hello\nWorld");
    expect(transcriptText("1\n00:00:01,000 --> 00:00:02,000\nHoi\n", "srt")).toBe("Hoi");
    expect(
      transcriptText(JSON.stringify({ segments: [{ speaker: "Ann", body: "Hi" }, { speaker: "Ann", body: "there" }, { speaker: "Bob", body: "Yo" }] }), "json")
    ).toBe("Ann:\nHi\nthere\nBob:\nYo");
    expect(transcriptText("<p>One &amp; two</p><script>x()</script><p>Three</p>", "html")).toBe("One & two\nThree");
    expect(transcriptText("   ", "text")).toBeNull();
    expect(transcriptText("{bad", "json")).toBeNull();
  });
});
