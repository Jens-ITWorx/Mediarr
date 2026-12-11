import { describe, expect, it } from "vitest";
import { currentFolderIgnoreAction, visibleBrowserEntries } from "./workbench-ignored-folders.js";

const entry = (name: string, ignored = false) => ({ name, path: `/d/${name}`, relativePath: name, directory: true, ignored });

describe("OP102 ignored folders in the import browser", () => {
  it("hides ignored folders until asked and counts them", () => {
    const entries = [entry("junk", true), entry("movie"), entry("old", true)];
    expect(visibleBrowserEntries(entries, false)).toEqual({ visible: [entries[1]], hiddenCount: 2 });
    expect(visibleBrowserEntries(entries, true).visible).toHaveLength(3);
  });

  it("offers ignore below the root, undo on an ignored folder and names an ignoring parent", () => {
    expect(currentFolderIgnoreAction({ relativePath: "" })).toEqual({ kind: "none" });
    expect(currentFolderIgnoreAction({ relativePath: "junk\\" })).toEqual({ kind: "ignore", relativePath: "junk" });
    expect(currentFolderIgnoreAction({ relativePath: "junk", ignored: { id: "a", relativePath: "junk" } })).toEqual({
      kind: "undo",
      id: "a",
      viaParent: null,
    });
    expect(
      currentFolderIgnoreAction({ relativePath: "junk/sub", ignored: { id: "a", relativePath: "junk" } })
    ).toEqual({ kind: "undo", id: "a", viaParent: "junk" });
  });
});
