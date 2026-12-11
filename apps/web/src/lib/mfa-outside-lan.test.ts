import { describe, expect, it } from "vitest";
import { outsideLanLocksOut, outsideLanNotes } from "./mfa-outside-lan.js";

describe("ST096 outside-LAN explanation", () => {
  it("says nothing without the admin diagnostics", () => {
    expect(outsideLanNotes(undefined)).toEqual([]);
    expect(outsideLanNotes({ required: false })).toEqual([]);
  });
  it("warns first when a proxy forwards but is not trusted", () => {
    const notes = outsideLanNotes({ required: false, requestAddress: "172.18.0.2", requestIsLan: true, trustedProxiesConfigured: false, forwardedHeaderPresent: true, sessionHasSecondFactor: false });
    expect(notes.map((note) => note.key)).toEqual(["st096.proxyNotTrusted", "st096.addressDirect", "st096.seenAsLan"]);
    expect(notes[0]!.tone).toBe("warning");
  });
  it("explains a trusted proxy and warns about locking yourself out", () => {
    const status = { required: false, requestAddress: "203.0.113.4", requestIsLan: false, trustedProxiesConfigured: true, forwardedHeaderPresent: true, sessionHasSecondFactor: false };
    expect(outsideLanNotes(status).map((note) => note.key)).toEqual(["st096.addressFromProxy", "st096.seenAsOutside", "st096.wouldLockOut"]);
    expect(outsideLanLocksOut(status)).toBe(true);
    expect(outsideLanLocksOut({ ...status, sessionHasSecondFactor: true })).toBe(false);
    expect(outsideLanLocksOut({ required: false })).toBe(false);
  });
});
