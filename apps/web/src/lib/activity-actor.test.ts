import { describe, expect, it } from "vitest";
import { activityActorLabel } from "./activity-actor.js";

describe("activity actor attribution", () => {
  it("names the person and distinguishes automation, removed accounts and old servers", () => {
    expect(activityActorLabel({ kind: "user", name: "jens" })).toContain("jens");
    expect(activityActorLabel({ kind: "system", name: null })).toBeTruthy();
    expect(activityActorLabel({ kind: "user", name: null })).toBeTruthy();
    expect(activityActorLabel(undefined)).toBeNull();
  });
});
