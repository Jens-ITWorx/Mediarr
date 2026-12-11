import { describe, expect, it, vi } from "vitest";
import { comicArcSearchTargets, comicArcSignature, parseComicArc, parseComicArcList, reviewComicArcSearch, runComicArcSearch, type ComicArc } from "./comic-story-arcs.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const arc = (count = 2): ComicArc => ({ id: uuid(1), name: "Crossover", members: Array.from({ length: count }, (_, position) => ({
  position, seriesTitle: `Series ${position}`, issueIdentifier: "1", seriesId: uuid(100 + position), issueId: uuid(200 + position), state: "wanted",
})) });
const noMatch = { grabbed: false, perSlot: [{ slot: "default", result: { grabbed: false, grabId: null, reason: "no acceptable candidate", attemptId: "attempt", snapshotId: "snapshot" } }] };
const grabbed = { grabbed: true, perSlot: [{ slot: "default", result: { grabbed: true, grabId: "grab", reason: null, attemptId: "attempt", snapshotId: "snapshot" } }] };

describe("truthful comic arc evidence", () => {
  it("preserves ambiguous volume/issue matches and excludes all but uniquely followed wanted issues", () => {
    const value = arc(6);
    value.members[1]!.state = "owned";
    value.members[2]!.state = "not_followed";
    value.members[3] = { ...value.members[3]!, state: "not_in_library", issueId: null };
    value.members[4] = { ...value.members[4]!, state: "ambiguous", issueId: null, seriesId: null };
    value.members[5]!.state = "needs_review";
    expect(parseComicArc(value, value.id)).toEqual(value);
    expect(comicArcSearchTargets(value)).toEqual([{ resourceRef: `comic-issue:${uuid(200)}`, title: "Series 0 #1" }]);
    value.members[4]!.seriesId = uuid(104);
    expect(parseComicArc(value, value.id)?.members[4]?.state).toBe("ambiguous");
  });

  it("rejects malformed/contradictory evidence instead of treating it as a search/empty list", () => {
    const value = arc(1);
    for (const invalid of [null, {}, { ...value, id: uuid(9) }, { ...value, members: null },
      { ...value, members: [{ ...value.members[0], position: 3 }] },
      { ...value, members: [{ ...value.members[0], state: "unknown" }] },
      { ...value, members: [{ ...value.members[0], issueId: null }] },
      { ...value, members: [{ ...value.members[0], state: "ambiguous" }] }])
      expect(parseComicArc(invalid, value.id)).toBeNull();
    expect(parseComicArcList({ arcs: [] })).toEqual([]);
    expect(parseComicArcList({})).toBeNull();
    expect(parseComicArcList({ arcs: [{ id: value.id, name: value.name, publisher: null, members: 1 }] })).toHaveLength(1);
    expect(parseComicArcList({ arcs: [{ id: value.id, name: value.name, publisher: null, members: -1 }] })).toBeNull();
  });

  it("bounds reviews to 25 distinct eligible identities and retains explicit repeat fences", () => {
    const value = arc(30);
    value.members.push({ ...value.members[0]!, position: 30 });
    const review = reviewComicArcSearch(value, new Set([`comic-issue:${uuid(200)}`]));
    expect(review.targets).toHaveLength(25);
    expect(new Set(review.targets.map(target => target.resourceRef)).size).toBe(25);
    expect(review.targets.some(target => target.resourceRef === `comic-issue:${uuid(200)}`)).toBe(false);
    expect(review.signature).toBe(comicArcSignature(value));
  });
});

describe("bounded reviewed comic arc acquisition", () => {
  it("uses exact issue refs, refreshes membership before every dispatch and reports actual outcomes", async () => {
    const value = arc();
    const read = vi.fn(async () => value);
    const send = vi.fn().mockResolvedValueOnce(grabbed).mockResolvedValueOnce(noMatch);
    const progress = vi.fn();
    const response = await runComicArcSearch(reviewComicArcSearch(value, new Set()), read, send, () => true, progress);
    expect(read).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(([target]) => target.resourceRef)).toEqual([`comic-issue:${uuid(200)}`, `comic-issue:${uuid(201)}`]);
    expect(response).toMatchObject({ changed: false, result: { requested: 2, completed: 2, grabbed: 1, noMatch: 1, failed: 0, remaining: [] } });
    expect(progress).toHaveBeenCalledTimes(2);
  });

  it("stops unsent work after the in-flight result settles", async () => {
    const value = arc();
    let allowed = true;
    let finish!: (value: unknown) => void;
    let begun!: () => void;
    const started = new Promise<void>(resolve => { begun = resolve; });
    const send = vi.fn(() => { begun(); return new Promise(resolve => { finish = resolve; }); });
    const running = runComicArcSearch(reviewComicArcSearch(value, new Set()), async () => value, send, () => allowed, vi.fn());
    await started;
    allowed = false;
    finish(grabbed);
    const response = await running;
    expect(send).toHaveBeenCalledTimes(1);
    expect(response.result).toMatchObject({ completed: 1, grabbed: 1, remaining: [{ resourceRef: `comic-issue:${uuid(201)}` }] });
  });

  it("does not send after authority loss during the fresh read", async () => {
    const value = arc();
    let allowed = true;
    const send = vi.fn();
    const response = await runComicArcSearch(reviewComicArcSearch(value, new Set()), async () => { allowed = false; return value; }, send, () => allowed, vi.fn());
    expect(send).not.toHaveBeenCalled();
    expect(response.result).toMatchObject({ completed: 0, remaining: expect.any(Array) });
    expect(response.result.remaining).toHaveLength(2);
  });

  it.each(["membership", "owned", "read-error"])("retains unsent targets when current evidence changes: %s", async cause => {
    const value = arc();
    const updated = structuredClone(value);
    if (cause === "membership") updated.members[1]!.issueId = uuid(999);
    else updated.members[1]!.state = "owned";
    let reads = 0;
    const read = async () => { if (++reads === 1) return value; if (cause === "read-error") throw new Error("unavailable"); return updated; };
    const send = vi.fn(async () => noMatch);
    const response = await runComicArcSearch(reviewComicArcSearch(value, new Set()), read, send, () => true, vi.fn());
    expect(send).toHaveBeenCalledTimes(1);
    expect(response.changed).toBe(true);
    expect(response.result).toMatchObject({ completed: 1, failed: 0, remaining: [{ resourceRef: `comic-issue:${uuid(201)}` }] });
  });

  it("records an uncertain request once without automatic retry", async () => {
    const value = arc(1);
    const send = vi.fn(async () => { throw new Error("connection lost after dispatch"); });
    const response = await runComicArcSearch(reviewComicArcSearch(value, new Set()), async () => value, send, () => true, vi.fn());
    expect(send).toHaveBeenCalledTimes(1);
    expect(response.result).toMatchObject({ completed: 1, failed: 1, retryable: [], remaining: [] });
    expect(response.result.outcomes[0]?.outcome.status).toBe("failed");
  });
});
