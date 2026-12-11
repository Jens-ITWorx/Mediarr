import { describe, expect, it } from "vitest";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import {
  policyTabFromHash,
  settingsGroupFromHash,
  settingsDestination,
  settingsReturnSearch,
} from "./settings-navigation.js";

describe("Settings navigation", () => {
  it("recognizes the first-class Profiles workspace without requiring a Studio anchor", () => {
    expect(settingsDestination("/settings/profiles", "")?.id).toBe("profiles");
    expect(settingsDestination("/settings/profiles", "#profiles")?.id).toBe("profiles");
    expect(settingsDestination("/settings/profiles", "unknown")).toBeUndefined();
    expect(settingsDestination("/studio", "#profiles")?.id).toBe("profiles");
  });
  it("selects durable categories without swallowing existing editor anchors", () => {
    expect(settingsDestination("/settings/release-restrictions", "")?.id).toBe(
      "release-restrictions"
    );
    expect(settingsDestination("/settings/release-restrictions", "#release-restrictions")?.id).toBe(
      "release-restrictions"
    );
    expect(settingsDestination("/settings/release-restrictions", "unknown")).toBeUndefined();
    expect(settingsGroupFromHash("#settings-group-access")).toBe("access");
    expect(settingsGroupFromHash("settings-group-connections")).toBe("connections");
    expect(settingsGroupFromHash("download-clients")).toBe("acquisition");
    expect(settingsGroupFromHash("unknown")).toBe("library");
    expect(settingsDestination("/settings", "download-clients")?.id).toBe("download-clients");
  });
  it("limits breadcrumbs to a known editor on its actual owner route", () => {
    expect(settingsDestination("/studio", "profiles")?.id).toBe("profiles");
    expect(settingsDestination("/studio", "#quality-definitions")?.id).toBe("quality-definitions");
    expect(settingsDestination("/security", "profiles")).toBeUndefined();
    expect(settingsDestination("/studio", "unknown")).toBeUndefined();
  });

  it("restores only bounded Settings context, never a specialist filter or return URL", () => {
    expect(settingsReturnSearch({ settingsQuery: "  quality profile " })).toEqual({
      q: "  quality profile ",
    });
    expect(
      settingsReturnSearch({ q: "specialist filter", returnTo: "https://example.com" })
    ).toEqual({});
    expect(settingsReturnSearch({ settingsQuery: { q: "bad" } })).toEqual({});
    expect(settingsReturnSearch({ settingsQuery: "x".repeat(1000) }).q).toHaveLength(160);
  });

  it("preserves URL context through same-page tabs and browser history", async () => {
    const root = createRootRoute();
    const history = createMemoryHistory({
      initialEntries: ["/studio?settingsQuery=quality#profiles"],
    });
    const router = createRouter({
      routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: "/studio" })]),
      history,
    });
    await router.load();
    expect(policyTabFromHash(router.state.location.hash)).toBe("profiles");
    await router.navigate({ hash: "quality-definitions", search: true });
    expect(policyTabFromHash(router.state.location.hash)).toBe("definitions");
    expect(settingsReturnSearch(router.state.location.search)).toEqual({ q: "quality" });
    history.back();
    await router.load();
    expect(policyTabFromHash(router.state.location.hash)).toBe("profiles");
    history.forward();
    await router.load();
    expect(policyTabFromHash(router.state.location.hash)).toBe("definitions");
    expect(settingsReturnSearch(router.state.location.search)).toEqual({ q: "quality" });
  });
});
