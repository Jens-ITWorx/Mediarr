import { describe, expect, it } from "vitest";
import {
  buildAddRepresentationSelection,
  isAddRepresentationSelectionReady,
  isAddSetupSelectionFailure,
  summarizeAddRepresentationProfile,
  type AddProfileReferences,
  type AddRepresentationProfile,
} from "./add-representation-profile.js";

const references: AddProfileReferences = {
  qualityProfiles: [{ id: "quality-hd", name: "Cinema HD", isDefault: true }],
  rootFolders: [{ id: "root-movies", label: "Films", domain: "movie" }],
  subtitleProfiles: [{ id: "subs-en", name: "English subtitles", isDefault: true }],
};

const profile: AddRepresentationProfile = {
  id: "setup-movies",
  name: "Movie editions",
  domain: "movie",
  isDefault: false,
  updatedAt: "2026-10-01T10:00:00.000Z",
  slots: [
    {
      key: "hd",
      label: "HD",
      qualityProfileId: "quality-hd",
      rootFolderId: "root-movies",
      lifecycle: { subtitlesEnabled: true, subtitleProfileId: null },
    },
  ],
};

describe("Add representation setup selection", () => {
  it("waits for every setup reference query before allowing either selection mode", () => {
    const ready = {
      referencesReady: true,
      queriesPending: false,
      queriesFailed: false,
      selectedProfileId: "",
      selectedProfileSelectable: false,
      inheritedDefaultSelectable: true,
    };

    expect(isAddRepresentationSelectionReady({ ...ready, referencesReady: false })).toBe(false);
    expect(isAddRepresentationSelectionReady({ ...ready, queriesPending: true })).toBe(false);
    expect(isAddRepresentationSelectionReady({ ...ready, queriesFailed: true })).toBe(false);
    expect(isAddRepresentationSelectionReady(ready)).toBe(true);
    expect(
      isAddRepresentationSelectionReady({ ...ready, inheritedDefaultSelectable: false })
    ).toBe(false);
    expect(
      isAddRepresentationSelectionReady({
        ...ready,
        selectedProfileId: profile.id,
        selectedProfileSelectable: true,
      })
    ).toBe(true);
    expect(
      isAddRepresentationSelectionReady({
        ...ready,
        selectedProfileId: profile.id,
        selectedProfileSelectable: false,
      })
    ).toBe(false);
  });

  it("requires setup reload only for named setup reference or revision errors", () => {
    expect(isAddSetupSelectionFailure(409, "Representation setup changed; reload before adding.")).toBe(
      true
    );
    expect(isAddSetupSelectionFailure(400, "The selected root folder is unavailable.")).toBe(true);
    expect(isAddSetupSelectionFailure(400, "The selected default subtitle profile is missing.")).toBe(
      true
    );
    expect(isAddSetupSelectionFailure(409, "Provider identity is ambiguous.")).toBe(false);
    expect(isAddSetupSelectionFailure(409, "The library entry is already assigned.")).toBe(false);
    expect(isAddSetupSelectionFailure(500, "Representation profile read failed.")).toBe(false);
  });

  it("derives friendly current labels and binds the selected setup revision", () => {
    const summary = summarizeAddRepresentationProfile(profile, "movie", references);

    expect(summary.selectable).toBe(true);
    expect(summary.slots).toEqual([
      {
        key: "hd",
        label: "HD",
        quality: "Cinema HD",
        root: "Films",
        subtitles: "Installation default · English subtitles",
      },
    ]);
    expect(buildAddRepresentationSelection(profile.id, [summary])).toEqual({
      representationProfileId: profile.id,
      expectedRepresentationProfileUpdatedAt: profile.updatedAt,
    });
  });

  it("keeps inherited defaults dynamic and marks broken setup references unselectable", () => {
    expect(buildAddRepresentationSelection("", [])).toEqual({ representationProfileId: null });

    const broken = summarizeAddRepresentationProfile(
      {
        ...profile,
        slots: [
          {
            ...profile.slots[0]!,
            qualityProfileId: "deleted-quality",
            rootFolderId: "deleted-root",
            lifecycle: { subtitlesEnabled: true, subtitleProfileId: "deleted-subtitle" },
          },
        ],
      },
      "movie",
      references
    );

    expect(broken.selectable).toBe(false);
    expect(broken.diagnostics).toHaveLength(3);
    expect(() => buildAddRepresentationSelection(profile.id, [broken])).toThrow(
      /current references/
    );
  });

  it("diagnoses invalid subtitle references even when subtitles are disabled", () => {
    const broken = summarizeAddRepresentationProfile(
      {
        ...profile,
        slots: [
          {
            ...profile.slots[0]!,
            clientTag: "shared",
            lifecycle: { subtitlesEnabled: false, subtitleProfileId: "deleted-subtitle" },
          },
          {
            ...profile.slots[0]!,
            key: "uhd",
            clientTag: "shared",
            lifecycle: { subtitlesEnabled: true, subtitleProfileId: null },
          },
        ],
      },
      "movie",
      references
    );

    expect(broken.selectable).toBe(false);
    expect(broken.diagnostics).toContain("Slot “HD” references an unknown subtitle profile.");
    expect(broken.diagnostics).toContain("The setup contains ambiguous slot routing labels.");
  });
});
