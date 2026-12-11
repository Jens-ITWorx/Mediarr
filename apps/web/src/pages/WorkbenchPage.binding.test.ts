import { describe, expect, it } from "vitest";
import { unregisteredMediaBindingDomain, unregisteredMediaProvenance } from "./WorkbenchPage.js";

describe("Workbench unregistered-media binding reachability", () => {
  it("exposes explicit binding only for available supported recovery domains", () => {
    for (const domain of [
      "podcast",
      "creator",
      "comic",
      "book",
      "audiobook",
      "music",
      "rom",
    ] as const) {
      expect(unregisteredMediaBindingDomain("available", domain)).toBe(domain);
    }

    expect(unregisteredMediaBindingDomain("registered", "comic")).toBeNull();
    expect(unregisteredMediaBindingDomain("stale", "comic")).toBeNull();
    expect(unregisteredMediaBindingDomain("available", "movie")).toBeNull();
    expect(unregisteredMediaBindingDomain("available", null)).toBeNull();
  });

  it("labels findings recovered from an interrupted Book import journal", () => {
    expect(unregisteredMediaProvenance({ bookImport: null })).toBeNull();
    expect(unregisteredMediaProvenance({})).toBeNull();
    expect(
      unregisteredMediaProvenance({
        bookImport: { kind: "book_import_journal", journalStatus: "completed" },
      })
    ).toBe("Interrupted Book import · journal completed");
    expect(
      unregisteredMediaProvenance({
        bookImport: { kind: "book_import_journal", journalStatus: "executing", settling: false },
      })
    ).toBe("Interrupted Book import · journal stopped while executing");
    expect(
      unregisteredMediaProvenance({
        bookImport: { kind: "book_import_journal", journalStatus: "executing", settling: true },
      })
    ).toBe("Book import in progress · journal executing, may still be running");
  });
});
