import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSettingsSearch } from "../lib/settings-search.js";
import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  matchesSettingsQuery,
  type SettingsSectionId,
} from "./settings-sections.js";

const EXPECTED: readonly { id: SettingsSectionId; to: string; hash: string }[] = [
  { id: "general", to: "/system", hash: "general" },
  { id: "media-management", to: "/studio", hash: "media-management" },
  { id: "profiles", to: "/settings/profiles", hash: "profiles" },
  {
    id: "release-restrictions",
    to: "/settings/release-restrictions",
    hash: "release-restrictions",
  },
  { id: "quality-definitions", to: "/studio", hash: "quality-definitions" },
  { id: "custom-formats", to: "/studio", hash: "custom-formats" },
  { id: "download-clients", to: "/settings", hash: "download-clients" },
  { id: "indexers", to: "/indexers", hash: "indexers" },
  { id: "import-lists", to: "/import-lists", hash: "import-lists" },
  { id: "connections-notifications", to: "/integrations", hash: "connections-notifications" },
  { id: "metadata-providers", to: "/integrations", hash: "metadata-providers" },
  { id: "subtitle-providers", to: "/subtitles", hash: "providers" },
  { id: "subtitle-profiles", to: "/subtitles", hash: "profiles" },
  { id: "media-servers", to: "/integrations", hash: "media-servers" },
  { id: "publishers", to: "/integrations", hash: "publishers" },
  { id: "users-security", to: "/security", hash: "users-security" },
  { id: "api-tokens", to: "/security", hash: "api-tokens" },
  { id: "operations", to: "/operations", hash: "operations" },
  { id: "backup-restore", to: "/system", hash: "backup-restore" },
  { id: "updates", to: "/system", hash: "updates" },
  { id: "advanced", to: "/system", hash: "advanced" },
];

const ANCHOR_OWNER: Record<SettingsSectionId, string> = {
  general: "SystemPage.tsx",
  "media-management": "StudioPage.tsx",
  profiles: "QualityProfilesPage.tsx",
  "release-restrictions": "ReleaseRestrictionsPage.tsx",
  "quality-definitions": "../components/PolicyExperience.tsx",
  "custom-formats": "../components/PolicyExperience.tsx",
  "download-clients": "SettingsPage.tsx",
  indexers: "IndexersPage.tsx",
  "import-lists": "ImportListsPage.tsx",
  "connections-notifications": "IntegrationsPage.tsx",
  "metadata-providers": "../components/MetadataProvidersPanel.tsx",
  "subtitle-providers": "SubtitlesPage.tsx",
  "subtitle-profiles": "SubtitlesPage.tsx",
  "media-servers": "IntegrationsPage.tsx",
  publishers: "IntegrationsPage.tsx",
  "users-security": "SecurityPage.tsx",
  "api-tokens": "../components/ApiTokensPanel.tsx",
  operations: "OperationsPage.tsx",
  "backup-restore": "SystemPage.tsx",
  updates: "SystemPage.tsx",
  advanced: "SystemPage.tsx",
};

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

describe("Settings information architecture", () => {
  it("distinguishes deployment-owned values from editable general preferences", () => {
    const general = SETTINGS_SECTIONS.find((section) => section.id === "general")!;
    const config = source("../../../../packages/config/src/index.ts");
    for (const name of ["MEDIARR_HOST", "MEDIARR_PORT", "MEDIARR_LOG_LEVEL"]) {
      expect(general.guidance).toContain(name);
      expect(config).toContain(`${name}:`);
    }
    expect(general.guidance).toContain("restart Mediarr");
    expect(general.guidance).toContain("port mapping");
    expect(general.keywords).not.toContain("timezone");
    expect(general.keywords).not.toContain("branding");
    expect(general.keywords).not.toContain("url base");
  });

  it("shows unsupported editor limitations on the directory and destination", () => {
    const profiles = SETTINGS_SECTIONS.find((section) => section.id === "profiles")!;
    const media = SETTINGS_SECTIONS.find((section) => section.id === "media-management")!;
    expect(profiles.guidance).toContain("allowed qualities, preferred targets, upgrades");
    expect(profiles.guidance).toContain("Release Restrictions");
    expect(media.guidance).toContain("Hardlink and recycle-bin policies have no editor here");
    expect(source("SettingsPage.tsx")).toContain("{section.guidance}");
    expect(source("../components/SettingsContext.tsx")).toContain("{section.guidance}");
    expect(
      SETTINGS_SECTIONS.find((section) => section.id === "media-servers")!.keywords
    ).not.toContain("kodi");
  });

  it("places every editor in exactly one intent group without losing its deep link", () => {
    const grouped = SETTINGS_GROUPS.flatMap((group) => [...group.sections]);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...grouped].sort()).toEqual(SETTINGS_SECTIONS.map((section) => section.id).sort());
  });

  it("finds settings through punctuation, accent variants and combined intent terms", () => {
    const security = SETTINGS_SECTIONS.find((section) => section.id === "users-security")!;
    const metadata = SETTINGS_SECTIONS.find((section) => section.id === "metadata-providers")!;
    const subtitleProviders = SETTINGS_SECTIONS.find(
      (section) => section.id === "subtitle-providers"
    )!;
    const translate = (key: string) => (key === metadata.labelKey ? "Métadonnées" : key);
    expect(matchesSettingsQuery(security, "two factor", translate)).toBe(true);
    expect(matchesSettingsQuery(security, "two-factor recovery", translate)).toBe(true);
    expect(matchesSettingsQuery(security, "two factor torrent", translate)).toBe(false);
    expect(matchesSettingsQuery(metadata, "metadonnees", translate)).toBe(true);
    expect(matchesSettingsQuery(metadata, "API-key artwork", translate)).toBe(true);
    expect(
      matchesSettingsQuery(subtitleProviders, "translation endpoint credentials", translate)
    ).toBe(true);
    expect(matchesSettingsQuery(subtitleProviders, "LibreTranslate API key", translate)).toBe(true);
    expect(matchesSettingsQuery(metadata, "---", translate)).toBe(true);
  });
  it("exposes the exact twenty-one reviewed operator sections in canonical order", () => {
    expect(SETTINGS_SECTIONS).toHaveLength(21);
    expect(SETTINGS_SECTIONS.map(({ id, to, hash }) => ({ id, to, hash }))).toEqual(EXPECTED);
  });

  it("gives every section one unique, concrete deep link", () => {
    const ids = SETTINGS_SECTIONS.map((section) => section.id);
    const destinations = SETTINGS_SECTIONS.map((section) => `${section.to}#${section.hash}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(destinations).size).toBe(destinations.length);
    expect(SETTINGS_SECTIONS.every((section) => section.hash.length > 0)).toBe(true);
  });

  it("registers every destination route and renders every hash target", () => {
    const routeSource = source("../main.tsx");
    for (const section of SETTINGS_SECTIONS) {
      expect(routeSource, `missing route registration for ${section.to}`).toContain(
        `path: "${section.to}"`
      );
      expect(
        source(ANCHOR_OWNER[section.id]),
        `missing #${section.hash} in ${ANCHOR_OWNER[section.id]}`
      ).toContain(`id="${section.hash}"`);
    }

    // Anchors implemented in focused child components must also be mounted by their routed page.
    expect(source("IntegrationsPage.tsx")).toContain("<MetadataProvidersPanel />");
    expect(source("SecurityPage.tsx")).toContain("<ApiTokensPanel isAdmin={isAdmin} />");
    expect(source("StudioPage.tsx")).toContain("<PolicyExperience />");
    expect(source("SubtitlesPage.tsx")).toContain('id="providers"');
    expect(source("SubtitlesPage.tsx")).toContain('id="profiles"');
  });

  it("keeps Settings search bounded and URL-native for reload/share and Back/Forward", () => {
    expect(parseSettingsSearch({ q: "torrent clients" })).toEqual({ q: "torrent clients" });
    expect(parseSettingsSearch({ q: "  " })).toEqual({});
    expect(parseSettingsSearch({ q: 42 })).toEqual({});
    expect(parseSettingsSearch({ q: "x".repeat(200) }).q).toHaveLength(160);

    const routeSource = source("../main.tsx");
    const settingsSource = source("SettingsPage.tsx");
    expect(routeSource).toMatch(
      /path:\s*"\/settings",\s*component:\s*SettingsPage,\s*validateSearch:\s*parseSettingsSearch/
    );
    expect(settingsSource).toContain('useSearch({ from: "/settings" })');
    expect(settingsSource).toContain("useNavigate()");
    expect(settingsSource).not.toContain('const [query, setQuery] = useState("")');
    expect(settingsSource).not.toContain('window.location.hash = "download-clients"');
  });

  it("keeps the wide capability matrix contained and reports settings status honestly", () => {
    const settingsSource = source("SettingsPage.tsx");

    expect(settingsSource).toContain('className="w-full min-w-0 max-w-full overflow-x-auto"');
    expect(settingsSource).toContain('t("ux.settings.adminRequired")');
    expect(settingsSource).toContain('t("ux.settings.unavailable")');
    expect(settingsSource).not.toContain("open workspace");
    expect(settingsSource).not.toContain(': "available"');
  });

  it("keeps Settings-linked mutations fail-closed until admin and Observe state are known", () => {
    for (const relativePath of [
      "SettingsPage.tsx",
      "IndexersPage.tsx",
      "ImportListsPage.tsx",
      "IntegrationsPage.tsx",
      "../components/PolicyExperience.tsx",
    ]) {
      const surface = source(relativePath);
      expect(surface, `${relativePath} must verify the signed-in role`).toContain(
        'session.data?.user.role === "admin"'
      );
      expect(surface, `${relativePath} must fail closed while Observe is loading`).toContain(
        "observe.isPending"
      );
      expect(surface, `${relativePath} must fail closed when Observe cannot be read`).toContain(
        "observe.isError"
      );
      expect(surface, `${relativePath} must disable mutations in Observe`).toContain(
        "observe.data?.observe"
      );
    }

    const notifications = source("../components/NotificationCenter.tsx");
    expect(notifications).toContain("rules.isPending");
    expect(notifications).toContain("rules.isError");
    expect(notifications).toContain("classes.isPending");
    expect(notifications).toContain("classes.isError");
    expect(notifications).toContain("configurationDisabled || sweep.isPending");
  });
});
