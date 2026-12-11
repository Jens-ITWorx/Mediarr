import { describe, expect, it } from "vitest";
import { createAddFolderHandoff, isAddFolderHandoffCurrent } from "./add-folder-handoff.js";

const identity = { domain: "movie" as const, tmdbId: "42", title: "Example", year: 2024 };

describe("add folder handoff", () => {
  it("binds the exact identity and observed folder", () => {
    const handoff = createAddFolderHandoff({
      rootId: "root",
      relativeFolder: "Example (2024)",
      identity,
      evidenceIdentity: identity,
    });
    expect(handoff).not.toBeNull();
    expect(
      isAddFolderHandoffCurrent(handoff!, {
        rootId: "root",
        relativeFolder: "Example (2024)",
        identity,
      })
    ).toBe(true);
    expect(
      isAddFolderHandoffCurrent(handoff!, { rootId: "root", relativeFolder: "Other", identity })
    ).toBe(false);
  });

  it("refuses stale identity and unsafe folder paths", () => {
    expect(
      createAddFolderHandoff({
        rootId: "root",
        relativeFolder: "Example",
        identity,
        evidenceIdentity: { ...identity, tmdbId: "43" },
      })
    ).toBeNull();
    expect(
      createAddFolderHandoff({
        rootId: "root",
        relativeFolder: "../outside",
        identity,
        evidenceIdentity: identity,
      })
    ).toBeNull();
  });
});
