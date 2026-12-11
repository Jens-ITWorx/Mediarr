import { describe, expect, it } from "vitest";
import {
  assignmentPayload,
  assignmentIntentChanged,
  assignmentInventoryPath,
  assignmentPath,
  assignmentSelectionPath,
  assignmentTargetsPath,
  assignmentSelectionReviewPayload,
  assignmentSelectionPayload,
  updateAssignmentSelection,
  movieAssignmentLabel,
  movieAssignmentPath,
  sortAssignmentFiles,
  type AssignmentReview,
  type MovieAssignmentReview,
} from "./series-file-assignments.js";

const review: AssignmentReview = {
  fileAssetId: "file",
  path: "/media/a.mkv",
  revision: "revision-1",
  currentTargetIds: ["one"],
  currentEpisodeIds: ["episode-one"],
  truncated: false,
  targets: ["one", "two"].map((id) => ({
    id,
    episodeId: `episode-${id}`,
    seasonNumber: 1,
    episodeNumber: id === "one" ? 1 : 2,
    title: id,
    slotKey: "hd",
    available: true,
  })),
};

const movieReview: MovieAssignmentReview = {
  fileAssetId: "movie-file",
  path: "/media/movie.mkv",
  revision: "movie-revision",
  currentTargetIds: ["theatrical-target"],
  currentEditionIds: ["theatrical-edition"],
  truncated: false,
  targets: [
    {
      id: "theatrical-target",
      editionId: "theatrical-edition",
      editionName: "Theatrical",
      slotKey: "default",
      available: true,
    },
    {
      id: "extended-target",
      editionId: "extended-edition",
      editionName: "Extended",
      slotKey: "remux",
      available: true,
    },
  ],
};

describe("Series file assignment intent", () => {
  it("requests 100 files per page with encoded item IDs and server sorting", () => {
    expect(assignmentInventoryPath(assignmentPath("a/b"), 3, "size-desc")).toBe(
      "/series/a%2Fb/file-assignments?page=3&pageSize=100&sort=size-desc"
    );
    expect(assignmentInventoryPath(movieAssignmentPath("m?a"), 1, "size-asc")).toBe(
      "/movies/m%3Fa/file-assignments?page=1&pageSize=100&sort=size-asc"
    );
    expect(assignmentInventoryPath(assignmentPath("series"), 2, "path")).toBe(
      "/series/series/file-assignments?page=2&pageSize=100&sort=path"
    );
  });

  it("detects mismatched legacy episode ownership even when target IDs match", () => {
    expect(
      assignmentIntentChanged(
        { ...review, currentEpisodeIds: ["wrong-episode"] },
        ["one"],
        (target) => target.episodeId
      )
    ).toBe(true);
    expect(assignmentIntentChanged(review, ["one"], (target) => target.episodeId)).toBe(false);
  });

  it("sorts numeric file sizes with stable ties without mutating inventory", () => {
    const files = [
      { fileAssetId: "large", path: "/a", sizeBytes: 1000, currentTargetIds: [], detached: false },
      { fileAssetId: "small", path: "/z", sizeBytes: 9, currentTargetIds: [], detached: false },
    ];
    expect(sortAssignmentFiles(files, "size-asc").map((file) => file.fileAssetId)).toEqual([
      "small",
      "large",
    ]);
    expect(sortAssignmentFiles(files, "size-desc").map((file) => file.fileAssetId)).toEqual([
      "large",
      "small",
    ]);
    expect(files[0]?.fileAssetId).toBe("large");
  });
  it("encodes identifiers without accepting paths", () => {
    expect(assignmentPath("a/b", "c?d")).toBe("/series/a%2Fb/file-assignments/c%3Fd");
  });
  it("requires explicit confirmation and current authority", () => {
    expect(() => assignmentPayload(review, ["two"], false, true)).toThrow();
    expect(() => assignmentPayload(review, ["two"], true, false)).toThrow();
  });
  it("sends only the reviewed revision and complete target set", () => {
    expect(assignmentPayload(review, ["two", "one"], true, true)).toEqual({
      revision: "revision-1",
      targetIds: ["one", "two"],
    });
    expect(assignmentPayload(review, [], true, true)).toEqual({
      revision: "revision-1",
      targetIds: [],
    });
  });
  it("rejects partial evidence, duplicates, foreign or unavailable targets", () => {
    for (const targets of [["other"], ["one", "one"]])
      expect(() => assignmentPayload(review, targets, true, true)).toThrow();
    expect(() => assignmentPayload({ ...review, truncated: true }, [], true, true)).toThrow();
    expect(() => assignmentPayload({ ...review, revision: "" }, [], true, true)).toThrow();
    expect(() =>
      assignmentPayload(
        { ...review, targets: review.targets.map((target) => ({ ...target, available: false })) },
        ["two"],
        true,
        true
      )
    ).toThrow();
  });
});

describe("Movie file assignment intent", () => {
  it("detects missing or mismatched legacy edition ownership", () => {
    expect(
      assignmentIntentChanged(
        { ...movieReview, currentEditionIds: [] },
        ["theatrical-target"],
        (target) => target.editionId
      )
    ).toBe(true);
    expect(
      assignmentIntentChanged(
        { ...movieReview, currentEditionIds: ["wrong-edition"] },
        ["theatrical-target"],
        (target) => target.editionId
      )
    ).toBe(true);
    expect(
      assignmentIntentChanged(movieReview, ["theatrical-target"], (target) => target.editionId)
    ).toBe(false);
  });

  it("uses the Movie contract and labels edition targets", () => {
    expect(movieAssignmentPath("m/a", "f?b")).toBe("/movies/m%2Fa/file-assignments/f%3Fb");
    expect(movieAssignmentLabel(movieReview.targets[0]!)).toBe("Theatrical - default");
    expect(
      movieAssignmentLabel({ ...movieReview.targets[0]!, editionName: "Default edition" })
    ).toBe("Default edition - default");
    expect(movieAssignmentLabel({ ...movieReview.targets[0]!, editionName: null })).toBe(
      "Edition theatrical-edition - default"
    );
  });

  it("sends the reviewed Movie revision for correction and detach", () => {
    expect(assignmentPayload(movieReview, ["extended-target"], true, true)).toEqual({
      revision: "movie-revision",
      targetIds: ["extended-target"],
    });
    expect(assignmentPayload(movieReview, [], true, true)).toEqual({
      revision: "movie-revision",
      targetIds: [],
    });
    expect(() => assignmentPayload(movieReview, ["foreign-target"], true, true)).toThrow();
  });
});

describe("Paged assignment selection review", () => {
  it("opts into bounded selection evidence without changing legacy URLs", () => {
    const path = assignmentPath("a/b", "f?c");
    expect(assignmentSelectionPath(path)).toBe(
      "/series/a%2Fb/file-assignments/f%3Fc?reviewMode=selection"
    );
    expect(assignmentTargetsPath(path, 21)).toBe(
      "/series/a%2Fb/file-assignments/f%3Fc/targets?page=21&pageSize=100"
    );
    expect(assignmentInventoryPath(movieAssignmentPath("m"), 2, "path", "selection")).toBe(
      "/movies/m/file-assignments?page=2&pageSize=100&sort=path&reviewMode=selection"
    );
  });

  it("preserves off-page staging, deduplicates additions and permits removal of occupied targets", () => {
    const initial = ["off-page"];
    const staged = updateAssignmentSelection(initial, { id: "new-page", available: true }, true);
    expect(staged).toEqual(["new-page", "off-page"]);
    expect(initial).toEqual(["off-page"]);
    expect(updateAssignmentSelection(staged, { id: "new-page" }, true)).toEqual(staged);
    expect(updateAssignmentSelection(staged, { id: "off-page", available: false }, false)).toEqual([
      "new-page",
    ]);
    expect(() =>
      updateAssignmentSelection(staged, { id: "occupied", available: false }, true)
    ).toThrow();
  });

  it("enforces the 500 unique selection bound before preview", () => {
    const ids = Array.from({ length: 500 }, (_, index) => `target-${index}`);
    expect(assignmentSelectionReviewPayload(ids).targetIds).toHaveLength(500);
    expect(() => updateAssignmentSelection(ids, { id: "extra" }, true)).toThrow();
    expect(() => assignmentSelectionReviewPayload(["one", "one"])).toThrow();
  });

  it("requires an explicit preview of the exact selection, including detach", () => {
    const preview = { review, targetIds: ["two"] };
    expect(() => assignmentSelectionPayload(null, ["two"], true, true)).toThrow();
    expect(() => assignmentSelectionPayload(preview, ["one"], true, true)).toThrow();
    expect(() => assignmentSelectionPayload(preview, [], true, true)).toThrow();
    expect(assignmentSelectionPayload(preview, ["two"], true, true)).toEqual({
      revision: "revision-1",
      targetIds: ["two"],
      reviewMode: "selection",
    });
    expect(assignmentSelectionPayload({ review, targetIds: [] }, [], true, true)).toEqual({
      revision: "revision-1",
      targetIds: [],
      reviewMode: "selection",
    });
  });

  it("keeps confirmation, authority and complete available evidence mandatory after preview", () => {
    const preview = { review, targetIds: ["two"] };
    expect(() => assignmentSelectionPayload(preview, ["two"], false, true)).toThrow();
    expect(() => assignmentSelectionPayload(preview, ["two"], true, false)).toThrow();
    for (const invalid of [
      { ...review, truncated: true },
      { ...review, blockedReason: "Foreign ownership" },
      { ...review, targets: review.targets.map((target) => ({ ...target, available: false })) },
    ])
      expect(() =>
        assignmentSelectionPayload({ review: invalid, targetIds: ["two"] }, ["two"], true, true)
      ).toThrow();
  });
});
