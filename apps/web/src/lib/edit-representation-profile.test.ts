import { describe, expect, it } from "vitest";
import {
  buildEditRepresentationRequest,
  editRepresentationRecoveryState,
  hasEditRepresentationAssignmentChanged,
  isEditRepresentationSaveReady,
} from "./edit-representation-profile.js";
import type { AddRepresentationProfileSummary } from "./add-representation-profile.js";

const summary = {
  profile: {
    id: "setup-a",
    name: "Movie setup",
    domain: "movie",
    isDefault: false,
    updatedAt: "2026-10-01T10:00:00.000Z",
    slots: [],
  },
  selectable: true,
  diagnostics: [],
  slots: [],
} satisfies AddRepresentationProfileSummary;

const readiness = {
  itemReady: true,
  referencesReady: true,
  queriesPending: false,
  queriesFailed: false,
  canMutate: true,
  pending: false,
  recoveryState: "ready" as const,
  selectedProfileId: "setup-a",
  selectedProfileSelectable: true,
  inheritedDefaultSelectable: true,
};

describe("Edit representation setup", () => {
  it("fails closed until current item, references, permission and conflict review are ready", () => {
    expect(isEditRepresentationSaveReady(readiness)).toBe(true);
    for (const patch of [
      { itemReady: false },
      { referencesReady: false },
      { queriesPending: true },
      { queriesFailed: true },
      { canMutate: false },
      { pending: true },
      { recoveryState: "reload" as const },
      { recoveryState: "review" as const },
      { selectedProfileSelectable: false },
    ]) {
      expect(isEditRepresentationSaveReady({ ...readiness, ...patch })).toBe(false);
    }
  });

  it("binds the explicit setup revision and current assignment, while null stays dynamic", () => {
    expect(buildEditRepresentationRequest("setup-a", "setup-old", [summary])).toEqual({
      representationProfileId: "setup-a",
      expectedRepresentationProfileUpdatedAt: "2026-10-01T10:00:00.000Z",
      expectedCurrentRepresentationProfileId: "setup-old",
    });
    expect(buildEditRepresentationRequest("", null, [summary])).toEqual({
      representationProfileId: null,
      expectedCurrentRepresentationProfileId: null,
    });
  });

  it("allows dynamic inheritance when setup reads succeed but no setup default is configured", () => {
    expect(
      isEditRepresentationSaveReady({
        ...readiness,
        selectedProfileId: "",
        inheritedDefaultSelectable: true,
      })
    ).toBe(true);
    expect(buildEditRepresentationRequest("", null, [summary])).toEqual({
      representationProfileId: null,
      expectedCurrentRepresentationProfileId: null,
    });
  });

  it("requires a reload and explicit review after selection and CAS responses only", () => {
    expect(editRepresentationRecoveryState(400)).toBe("reload");
    expect(editRepresentationRecoveryState(409)).toBe("reload");
    expect(editRepresentationRecoveryState(500)).toBe("ready");
    expect(editRepresentationRecoveryState(undefined)).toBe("ready");
  });

  it("compares against a pinned reviewed assignment while preserving null inheritance", () => {
    expect(hasEditRepresentationAssignmentChanged("setup-a", "setup-c")).toBe(true);
    expect(hasEditRepresentationAssignmentChanged("setup-a", "setup-a")).toBe(false);
    expect(hasEditRepresentationAssignmentChanged(null, null)).toBe(false);
    expect(hasEditRepresentationAssignmentChanged(null, "setup-c")).toBe(true);
    expect(hasEditRepresentationAssignmentChanged(undefined, "setup-c")).toBe(false);
  });
});
