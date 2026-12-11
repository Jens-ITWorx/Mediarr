import { describe, expect, it } from "vitest";
import { fieldLink, hashTargetsField } from "./field-deep-link.js";

describe("ST013 field deep links", () => {
  it("keeps the page and query and adds the field as fragment", () => {
    expect(fieldLink({ origin: "https://m.example", pathname: "/indexers", search: "?edit=abc" }, "abc-seeders")).toBe(
      "https://m.example/indexers?edit=abc#abc-seeders"
    );
    expect(fieldLink({ origin: "http://x", pathname: "/security", search: "" }, "mfa policy")).toBe("http://x/security#mfa%20policy");
  });
  it("matches only the field's own fragment", () => {
    expect(hashTargetsField("#abc-seeders", "abc-seeders")).toBe(true);
    expect(hashTargetsField("#mfa%20policy", "mfa policy")).toBe(true);
    expect(hashTargetsField("#abc", "abc-seeders")).toBe(false);
    expect(hashTargetsField("", "abc")).toBe(false);
    expect(hashTargetsField("#%E0%A4%A", "x")).toBe(false);
  });
});
