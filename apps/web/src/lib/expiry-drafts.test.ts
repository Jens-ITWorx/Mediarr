import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, draftFor, fieldKey, isSecretField } from "./expiry-drafts.js";

describe("SN084 drafts kept over an expired session", () => {
  it("never keeps a secret field", () => {
    expect(isSecretField({ type: "password", name: "x" })).toBe(true);
    expect(isSecretField({ type: "text", name: "apiKey" })).toBe(true);
    expect(isSecretField({ type: "text", id: "indexer-api-key" })).toBe(true);
    expect(isSecretField({ type: "text", name: "clientSecret" })).toBe(true);
    expect(isSecretField({ type: "text", autocomplete: "one-time-code" })).toBe(true);
    expect(isSecretField({ type: "text", name: "x", dataset: { secret: "" } })).toBe(true);
    expect(isSecretField({ type: "hidden", name: "csrf" })).toBe(true);
    expect(isSecretField({ type: "text", name: "baseUrl" })).toBe(false);
    expect(isSecretField({ type: "number", id: "seed-ratio" })).toBe(false);
  });
  it("finds a field by a stable id, else by its name", () => {
    expect(fieldKey({ id: "indexer-name" })).toBe("id:indexer-name");
    expect(fieldKey({ id: ":r1:", name: "priority" })).toBe("name:priority");
    expect(fieldKey({ id: "«r3»", name: "priority" })).toBe("name:priority");
    expect(fieldKey({})).toBeNull();
  });
  it("offers only this page's draft and only within a day", () => {
    const now = 10 * DRAFT_TTL_MS;
    const drafts = [
      { path: "/indexers", at: now - 1000, fields: [{ key: "id:a", value: "1" }] },
      { path: "/settings", at: now - 1000, fields: [] },
      { path: "/old", at: now - DRAFT_TTL_MS - 1, fields: [] },
    ];
    expect(draftFor(drafts, "/indexers", now)?.fields).toHaveLength(1);
    expect(draftFor(drafts, "/old", now)).toBeNull();
    expect(draftFor(drafts, "/nothing", now)).toBeNull();
  });
});
