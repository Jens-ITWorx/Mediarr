import { expect, it } from "vitest";
import type { NavGroup } from "../AppShell.js";
import { isMobileAdminPath, mobileAdminNavigation, mobileAdminReachable } from "./mobile-admin-navigation.js";
const groups: NavGroup[] = [
  { id: "Configuration", labelKey: "nav.section.configuration", ariaKey: "nav.section.configuration", items: [{ key: "nav.settings", to: "/settings" }] },
  { id: "System", labelKey: "nav.section.system", ariaKey: "nav.section.system", items: [{ key: "nav.system", to: "/system" }, { key: "nav.migration", to: "/migration" }, { key: "nav.policy", to: "/policy", requires: "adult" }, { key: "nav.shadow", to: "/shadow" }] },
];
it("groups tools once on phones, retaining route/access metadata and the exact desktop tree", () => {
  expect(mobileAdminNavigation(groups, false)).toBe(groups);
  const phone = mobileAdminNavigation(groups, true), manage = phone.find(group => group.id === "Configuration")!;
  expect(manage.items.map(item => item.to)).toEqual(["/settings", "/release-lab", "/policy", "/shadow", "/migration"]);
  expect(phone.find(group => group.id === "System")?.items.map(item => item.to)).toEqual(["/system"]);
  expect(manage.items.find(item => item.to === "/policy")?.requires).toBe("adult");
  expect(new Set(phone.flatMap(group => group.items.map(item => item.to))).size).toBe(6);
  expect(groups[1]?.items).toHaveLength(4);
});
it("keeps closed tool links out of roving focus and recognizes only exact tool route segments", () => {
  expect(mobileAdminReachable("/policy", true, false)).toBe(false);
  expect(mobileAdminReachable("/policy", true, true)).toBe(true);
  expect(mobileAdminReachable("/policy", false, false)).toBe(true);
  expect(mobileAdminReachable("/settings", true, false)).toBe(true);
  expect(isMobileAdminPath("/release-lab")).toBe(true);
  expect(isMobileAdminPath("/migration/review")).toBe(true);
  expect(isMobileAdminPath("/policy-other")).toBe(false);
});
