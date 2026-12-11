import { expect, it } from "vitest";
import { calendarPosterRef } from "./calendar.js";
import { posterIdentityForRef } from "../routes/artwork.js";

/** VI015 — each calendar entry names the identity whose poster stands for it on the week strip. */
it("maps each domain to the identity that carries its poster", () => {
  expect(calendarPosterRef({ domain: "movie", id: "m1", parentId: "m1" })).toBe("movie:m1");
  expect(calendarPosterRef({ domain: "movie", id: "m2", parentId: null })).toBe("movie:m2");
  expect(calendarPosterRef({ domain: "episode", id: "e1", parentId: "s1" })).toBe("series:s1");
  expect(calendarPosterRef({ domain: "comic", id: "i1", parentId: "c1" })).toBe("comic-series:c1");
  expect(calendarPosterRef({ domain: "podcast", id: "p1", parentId: "show1" })).toBe("podcast:show1");
  expect(calendarPosterRef({ domain: "audiobook", id: "a1", parentId: null })).toBe("audiobook-edition:a1");
  expect(posterIdentityForRef(calendarPosterRef({ domain: "episode", id: "e1", parentId: "s1" }))).toBe("s1");
});

it("names no poster for an episode or show without a parent", () => {
  expect(calendarPosterRef({ domain: "episode", id: "e1", parentId: null })).toBeNull();
  expect(calendarPosterRef({ domain: "podcast", id: "p1", parentId: null })).toBeNull();
  expect(calendarPosterRef({ domain: "comic", id: "i1", parentId: null })).toBeNull();
});
