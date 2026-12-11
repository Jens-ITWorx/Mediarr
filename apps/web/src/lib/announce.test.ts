import { describe, expect, it } from "vitest";
import { announce, monitorAnnouncement } from "./announce.js";

describe("toggle announcements (MA103)", () => {
  const words = { on: "Monitoring on for {name}", off: "Monitoring off for {name}" };
  it("names the state and the item", () => {
    expect(monitorAnnouncement(true, " Dune · season 2 ", words)).toBe("Monitoring on for Dune · season 2");
    expect(monitorAnnouncement(false, "Dune", words)).toBe("Monitoring off for Dune");
  });
  it("does nothing without a document", () => {
    expect(() => announce("x")).not.toThrow();
  });
});