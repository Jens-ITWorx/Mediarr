import { describe, expect, it } from "vitest";
import { t } from "../i18n/messages.js";
import { TOUR_STEPS, WHATS_NEW, modalDialogOpen, tourVisible, whatsNewVisible } from "./shell-intro.js";

describe("SN075 short tour", () => {
  it("shows for a new account until finished or skipped, and whenever asked for", () => {
    expect(tourVisible({ ready: true, prefs: {}, newAccount: true, requested: false, pathname: "/" })).toBe(true);
    expect(tourVisible({ ready: true, prefs: { tourDone: true }, newAccount: true, requested: false, pathname: "/" })).toBe(false);
    expect(tourVisible({ ready: true, prefs: {}, newAccount: false, requested: false, pathname: "/" })).toBe(false);
    // an older server says nothing about the account's age: no tour by itself
    expect(tourVisible({ ready: true, prefs: {}, newAccount: undefined, requested: false, pathname: "/" })).toBe(false);
    expect(tourVisible({ ready: false, prefs: { tourDone: true }, newAccount: false, requested: true, pathname: "/" })).toBe(true);
  });

  it("offers itself only on Start, but shows anywhere when asked for", () => {
    expect(tourVisible({ ready: true, prefs: {}, newAccount: true, requested: false, pathname: "/settings" })).toBe(false);
    expect(tourVisible({ ready: true, prefs: {}, newAccount: true, requested: false, pathname: "/movies/abc" })).toBe(false);
    expect(tourVisible({ ready: true, prefs: {}, newAccount: true, requested: true, pathname: "/settings" })).toBe(true);
  });

  it("steps aside while a modal dialog is open", () => {
    expect(modalDialogOpen({ querySelector: () => null })).toBe(false);
    expect(modalDialogOpen({ querySelector: (sel: string) => (sel.includes('aria-modal="true"') ? ({} as Element) : null) })).toBe(true);
    expect(modalDialogOpen(undefined)).toBe(false);
  });

  it("has three anchors, each with a title and one sentence", () => {
    expect(TOUR_STEPS.map((step) => step.target)).toEqual(["search", "mode", "start-customize"]);
    for (const step of TOUR_STEPS) expect(t(step.bodyKey).length).toBeGreaterThan(10);
  });
});

describe("SN033 what is new", () => {
  const base = { ready: true, prefs: {}, previousRevision: "a1", currentRevision: "b2", tourShowing: false };
  it("shows once after this browser saw an older revision", () => {
    expect(whatsNewVisible(base)).toBe(true);
    expect(whatsNewVisible({ ...base, prefs: { whatsNewSeen: WHATS_NEW.id } })).toBe(false);
    expect(whatsNewVisible({ ...base, previousRevision: "b2" })).toBe(false);
  });

  it("never shows on a first visit, without a revision or during the tour", () => {
    expect(whatsNewVisible({ ...base, previousRevision: null })).toBe(false);
    expect(whatsNewVisible({ ...base, currentRevision: null })).toBe(false);
    expect(whatsNewVisible({ ...base, tourShowing: true })).toBe(false);
  });

  it("lists exactly three changes", () => {
    expect(WHATS_NEW.items).toHaveLength(3);
  });
});
