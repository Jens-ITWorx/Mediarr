import { describe, expect, it } from "vitest";
import { DUMP_TONE, datImportReasonKey, dumpSummary, needsHashing, type DumpCheckRow } from "./game-dump.js";
import { englishCatalog } from "../i18n/messages.js";

const row = (state: DumpCheckRow["state"]): DumpCheckRow => ({ editionId: state, name: "x.gb", state, checkedAt: null, datName: null, knownName: null });

describe("game dump verification", () => {
  it("summarises outcomes and knows when hashing is needed", () => {
    const rows = [row("verified"), row("mismatch"), row("unknown"), row("packed"), row("not-checked")];
    expect(dumpSummary(rows)).toEqual({ verified: 1, mismatch: 1, unknown: 1, other: 2 });
    expect(needsHashing(rows)).toBe(true);
    expect(needsHashing([row("verified"), row("folder")])).toBe(false);
  });

  it("maps import reasons and states to catalogue keys", () => {
    expect(datImportReasonKey("no-roms")).toBe("gameDump.importReason.no-roms");
    expect(datImportReasonKey("weird")).toBe("gameDump.importReason.other");
    for (const reason of ["not-logiqx", "no-name", "no-roms", "too-large", "weird"]) expect(englishCatalog).toHaveProperty([datImportReasonKey(reason)]);
    for (const state of Object.keys(DUMP_TONE)) expect(englishCatalog).toHaveProperty([`gameDump.state.${state}`]);
  });
});
