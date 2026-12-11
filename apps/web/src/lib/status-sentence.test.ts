import { describe, expect, it } from "vitest";
import { movieStatusSentence } from "./status-sentence.js";

describe("movieStatusSentence", () => {
  it("dates a present title by its earliest file", () => {
    expect(
      movieStatusSentence({ fileTimes: ["2026-11-03T10:00:00Z", "2026-10-01T10:00:00Z"], monitored: true })
    ).toMatch(/^On disk since .*1.*ready to watch/);
    expect(movieStatusSentence({ fileTimes: [null], monitored: true })).toBe("On disk, ready to watch.");
  });

  it("tells a followed missing title is searched for, or when it comes out", () => {
    expect(movieStatusSentence({ fileTimes: [], monitored: true })).toBe(
      "Missing. Mediarr searches for it automatically."
    );
    expect(movieStatusSentence({ fileTimes: [], monitored: true, observing: true })).toMatch(/Observe/);
    expect(
      movieStatusSentence({ fileTimes: [], monitored: true, available: false, availableFrom: "2026-12-12T00:00:00Z" })
    ).toMatch(/^Comes out /);
    expect(movieStatusSentence({ fileTimes: [], monitored: true, available: false })).toMatch(/^Not available yet/);
  });

  it("says an unfollowed title is not searched for", () => {
    expect(movieStatusSentence({ fileTimes: [], monitored: false })).toMatch(/^Not followed/);
  });
});
