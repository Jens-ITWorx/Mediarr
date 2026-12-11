import { describe, expect, it } from "vitest";
import { editionTabs, initialEditionTab } from "./edition-tabs.js";

describe("FS035 edition tabs", () => {
  const editions = [
    { id: "ext", name: " Extended ", isDefault: false, monitored: false, files: [{ missing_since: null }, { missing_since: "2026-01-01" }] },
    { id: "th", name: null, isDefault: true, monitored: true, files: [{}] },
    { id: "dc", name: "Director's Cut", isDefault: false, files: [] },
  ];
  it("puts the default edition first and reports followed state and present files", () => {
    const tabs = editionTabs(editions);
    expect(tabs.map((tab) => tab.id)).toEqual(["th", "ext", "dc"]);
    expect(tabs[0]).toMatchObject({ name: null, followed: true, presentCount: 1 });
    expect(tabs[1]).toMatchObject({ name: "Extended", followed: false, presentCount: 1 });
  });
  it("fails closed: an edition without an answer is unknown, not followed", () => {
    expect(editionTabs(editions)[2]!.followed).toBeNull();
    expect(editionTabs([{ ...editions[0]!, monitored: "yes" }, editions[1]!])[1]!.followed).toBeNull();
  });
  it("shows no tabs for a single edition", () => {
    expect(editionTabs([editions[1]!])).toEqual([]);
  });
  it("opens the remembered tab only while it exists", () => {
    const tabs = editionTabs(editions);
    expect(initialEditionTab(tabs, "dc")).toBe("dc");
    expect(initialEditionTab(tabs, "gone")).toBe("th");
    expect(initialEditionTab([], "dc")).toBeNull();
  });
});
