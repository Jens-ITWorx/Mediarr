import { describe, expect, it } from "vitest";
import { passwordStrength } from "./password-strength.js";

describe("password strength at installation (SN080)", () => {
  it("calls anything under ten characters too short", () => {
    expect(passwordStrength("")).toBe("short");
    expect(passwordStrength("Ab1!xyz")).toBe("short");
  });
  it("rates length and variety, and never rewards repeats", () => {
    expect(passwordStrength("abcdefghij")).toBe("weak");
    expect(passwordStrength("aaaaaaaaaaaaaaaaaaaaaaaa")).toBe("weak");
    expect(passwordStrength("Mediarr-thuis1")).toBe("fair");
    expect(passwordStrength("correct horse battery staple")).toBe("strong");
    expect(passwordStrength("Tw33-Kopjes-Koffie-Graag")).toBe("strong");
  });
});
