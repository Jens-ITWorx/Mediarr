import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("operator navigation has no duplicate consumer request surface", () => {
  const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  it("does not mount or advertise a household request page", () => {
    expect(source("../main.tsx")).not.toContain('path: "/requests"');
    expect(source("../AppShell.tsx")).not.toContain('to: "/requests"');
    expect(source("./shortcuts.ts")).not.toContain('"/requests"');
  });
  it("does not hide library navigation from read-only viewers", () => {
    expect(source("../AppShell.tsx")).not.toContain("viewerNavVisible");
  });
  it("does not offer request approval settings in account management", () => {
    expect(source("../components/UserManagement.tsx")).not.toContain("requestPolicies");
    expect(source("../components/UserManagement.tsx")).not.toContain("household.policy");
  });
});
