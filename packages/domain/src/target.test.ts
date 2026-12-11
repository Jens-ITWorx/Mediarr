import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import {
  makeMediaTarget,
  parseResourceRef,
  withRepresentation,
  requireRepresentation,
  targetResourceRef,
  RepresentationRequiredError,
  type MediaTarget,
} from "./target.js";

describe("MediaTarget — canonical identity", () => {
  it("preserves a canonical episode identity and slot without inventing episode numbering", () => {
    const ref = `episode:${randomUUID()}`;
    const target = parseResourceRef(ref, "uhd");
    expect(targetResourceRef(target)).toBe(ref);
    expect(target.representationSlot).toBe("uhd");
    expect(target.child?.episode).toBeUndefined();
    expect(target.child?.season).toBeUndefined();
    expect(targetResourceRef(withRepresentation(target, "hd"))).toBe(ref);
  });
  it("requires a canonical identity id (rejects a numeric compat id or a title)", () => {
    expect(() => makeMediaTarget({ domain: "movie", identityId: "123" })).toThrow(
      /canonical identity id/
    );
    expect(() => makeMediaTarget({ domain: "movie", identityId: "Dune (2021)" })).toThrow(
      /canonical identity id/
    );
    const id = randomUUID();
    expect(makeMediaTarget({ domain: "movie", identityId: id }).identityId).toBe(id);
  });

  it("omits child/slot when not provided (exactOptionalPropertyTypes clean)", () => {
    const t = makeMediaTarget({ domain: "movie", identityId: randomUUID() });
    expect("child" in t).toBe(false);
    expect("representationSlot" in t).toBe(false);
  });

  it("builds a series target with a season/episode child identity (episode addressed by its own id)", () => {
    const id = randomUUID();
    const t = makeMediaTarget({
      domain: "series",
      identityId: id,
      child: { season: 2, episode: 5 },
    });
    expect(targetResourceRef(t)).toBe(`episode:${id}`);
  });

  it("round-trips a season resourceRef (plain season number, not S-prefixed)", () => {
    const id = randomUUID();
    const t = makeMediaTarget({ domain: "series", identityId: id, child: { season: 3 } });
    expect(targetResourceRef(t)).toBe(`season:${id}:3`);
  });

  it("keeps an explicit episode identity when only its season has been loaded", () => {
    const id = randomUUID();
    const target = makeMediaTarget({
      domain: "series",
      identityId: id,
      child: { kind: "episode", season: 2 },
    });
    expect(targetResourceRef(target)).toBe(`episode:${id}`);
  });

  it("resourceRef NEVER encodes the representation slot (the slot is carried separately, durably)", () => {
    const id = randomUUID();
    const t = makeMediaTarget({ domain: "movie", identityId: id, representationSlot: "2160p" });
    expect(targetResourceRef(t)).toBe(`movie:${id}`); // slot absent from the ref
    expect(targetResourceRef(t)).not.toContain("2160p");
  });
});

describe("MediaTarget — representation is mandatory in a multi-representation context", () => {
  const base = (): MediaTarget => makeMediaTarget({ domain: "movie", identityId: randomUUID() });

  it("throws (no implicit-slot fallback) when a multi-rep operation has no slot", () => {
    expect(() => requireRepresentation(base(), true, "delete")).toThrow(
      RepresentationRequiredError
    );
    expect(() => requireRepresentation(base(), true, "delete")).toThrow(
      /implicit-slot fallback is forbidden/
    );
  });

  it("returns the explicit slot when the multi-rep operation names one", () => {
    const t = withRepresentation(base(), "2160p");
    expect(requireRepresentation(t, true, "delete")).toBe("2160p");
  });

  it("allows a missing slot for a SINGLE-representation entity (no ambiguity to resolve)", () => {
    expect(requireRepresentation(base(), false, "delete")).toBeUndefined();
  });

  it("withRepresentation preserves the canonical identity and only scopes the slot", () => {
    const t = base();
    const scoped = withRepresentation(t, "1080p");
    expect(scoped.identityId).toBe(t.identityId);
    expect(scoped.domain).toBe(t.domain);
    expect(scoped.representationSlot).toBe("1080p");
    expect(t.representationSlot).toBeUndefined(); // original not mutated
  });
});
