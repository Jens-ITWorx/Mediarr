import { describe, expect, it, vi } from "vitest";
import { mergeDisplayPrefs, nextSynced } from "./account-display-prefs.js";

const local = { locale: "en" as const, density: "comfortable" as const };

describe("ST103 display preferences merge", () => {
  it("adopts what another device saved", () => {
    expect(mergeDisplayPrefs({ server: { locale: "nl", density: "dense" }, local, synced: null })).toEqual({
      apply: { locale: "nl", density: "dense" },
      upload: null,
    });
  });
  it("uploads a deliberate browser choice the account does not have yet, but not the defaults", () => {
    expect(mergeDisplayPrefs({ server: null, local: { locale: "nl", density: "comfortable" }, synced: null })).toEqual({
      apply: {},
      upload: { locale: "nl" },
    });
    expect(mergeDisplayPrefs({ server: null, local, synced: null })).toEqual({ apply: {}, upload: null });
  });
  it("uploads a local change made since the last agreement (e.g. refused under Observe)", () => {
    const merge = mergeDisplayPrefs({ server: { locale: "en", density: "comfortable" }, local: { locale: "nl", density: "comfortable" }, synced: { locale: "en", density: "comfortable" } });
    expect(merge).toEqual({ apply: {}, upload: { locale: "nl" } });
    expect(nextSynced({ locale: "en", density: "comfortable" }, merge, true)).toEqual({ locale: "nl", density: "comfortable" });
    expect(nextSynced({ locale: "en", density: "comfortable" }, merge, false)).toEqual({ locale: "en", density: "comfortable" });
  });
  it("lets the newer server value win over a stale local one", () => {
    expect(mergeDisplayPrefs({ server: { density: "dense" }, local: { locale: "en", density: "compact" }, synced: { density: "compact" } })).toEqual({
      apply: { density: "dense" },
      upload: null,
    });
  });
  it("does nothing when everything agrees", () => {
    expect(mergeDisplayPrefs({ server: { locale: "nl" }, local: { locale: "nl", density: "comfortable" }, synced: { locale: "nl" } })).toEqual({ apply: {}, upload: null });
  });
});

describe("display preference upload after an Observe refusal", () => {
  it("pauses the automatic upload for a while and resumes after a success", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    const { pauseUpload, resumeUpload, uploadPaused, REFUSED_UPLOAD_PAUSE_MS } = await import("./account-display-prefs.js");
    const now = 1_000_000;
    expect(uploadPaused("u1", now)).toBe(false);
    pauseUpload("u1", now);
    expect(uploadPaused("u1", now + 1)).toBe(true);
    expect(uploadPaused("u2", now + 1)).toBe(false);
    expect(uploadPaused("u1", now + REFUSED_UPLOAD_PAUSE_MS + 1)).toBe(false);
    resumeUpload("u1");
    expect(uploadPaused("u1", now + 1)).toBe(false);
    vi.unstubAllGlobals();
  });
});
