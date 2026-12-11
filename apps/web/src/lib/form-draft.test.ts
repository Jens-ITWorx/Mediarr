import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, clearFormDraft, draftFields, readFormDraft, writeFormDraft } from "./form-draft.js";

const memory = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
};

describe("MA019 form drafts", () => {
  it("never stores a secret field", () => {
    const fields = draftFields({ name: "qb", password: "hunter2", apiKey: "k", clientSecret: "s", host: "h" }, ["host"]);
    expect(fields).toEqual({ name: "qb" });
    const store = memory();
    writeFormDraft("client", { name: "qb", password: "hunter2" }, [], 1000, store);
    expect([...store.data.values()].join("")).not.toContain("hunter2");
  });

  it("restores only fresh drafts with fields of the same shape", () => {
    const store = memory();
    const base = { name: "", port: "8080", enabled: true, mappings: [] as string[] };
    writeFormDraft("client", { name: "Seedbox", port: 9, enabled: false, mappings: ["a"], extra: "x" }, [], 1000, store);
    expect(readFormDraft("client", base, 2000, store)).toEqual({ name: "Seedbox", enabled: false, mappings: ["a"] });
    expect(readFormDraft("client", base, 1000 + DRAFT_TTL_MS + 1, store)).toBeNull();
    expect(store.data.size).toBe(0);
  });

  it("forgets a cleared draft and survives broken storage", () => {
    const store = memory();
    writeFormDraft("add", { typed: "Dune" }, [], 1000, store);
    clearFormDraft("add", store);
    expect(readFormDraft("add", { typed: "" }, 1000, store)).toBeNull();
    store.setItem("mediarr.form-draft.bad", "{not json");
    expect(readFormDraft("bad", { typed: "" }, 1000, store)).toBeNull();
    const throwing = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
    expect(() => writeFormDraft("add", { typed: "a" }, [], 1, throwing)).not.toThrow();
    expect(readFormDraft("add", { typed: "" }, 1, throwing)).toBeNull();
  });
});
