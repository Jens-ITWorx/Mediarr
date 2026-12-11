import { describe, expect, it } from "vitest";
import { langAttribute } from "./lang-attribute.js";

describe("original titles in their own language (MA090)", () => {
  it("passes well-formed language codes", () => {
    expect(langAttribute("fr")).toBe("fr");
    expect(langAttribute("PT_br")).toBe("pt-BR");
    expect(langAttribute("zh-tw")).toBe("zh-TW");
  });
  it("drops anything else", () => {
    expect(langAttribute(null)).toBeUndefined();
    expect(langAttribute("")).toBeUndefined();
    expect(langAttribute("xx-yy-zz")).toBeUndefined();
    expect(langAttribute("french")).toBeUndefined();
  });
});