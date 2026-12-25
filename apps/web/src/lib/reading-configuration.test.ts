import { expect, it } from "vitest";
import {
  buildReadingConfiguration,
  isReadingConfigurationAck,
  readerConfigurationDraft,
} from "./reading-configuration.js";
const id = "11111111-2222-4333-8444-555555555555",
  revision = "a".repeat(64);
function draft() {
  return {
    ...readerConfigurationDraft("komga")!,
    url: "https://reader.example/komga",
    apiKey: "secret",
    pathMappings: [{ mediarrPath: "/media/books", serverPath: "/books" }],
  };
}
it("permits explicit account bootstrap without choosing a user or creating path mappings", () => {
  const value = buildReadingConfiguration(
    "komga",
    { ...draft(), userId: "", pathMappings: [] },
    null,
    false
  );
  expect(value?.settings.userId).toBe("");
  expect(value?.settings.pathMappings).toEqual([]);
  expect(value).not.toHaveProperty("expectedRevision");
});
it("preserves saved redacted credentials through omission and carries the exact revision", () => {
  const row = {
    id,
    kind: "komga",
    name: "Reader",
    enabled: true,
    revision,
    settings: {
      url: "https://reader.example",
      apiKey: "redacted",
      userId: "my-account",
      pathMappings: [],
    },
  };
  const value = readerConfigurationDraft("komga", row)!;
  expect(value.apiKey).toBe("");
  const payload = buildReadingConfiguration("komga", value, revision, true);
  expect(payload?.expectedRevision).toBe(revision);
  expect(payload?.settings).not.toHaveProperty("apiKey");
  expect(buildReadingConfiguration("komga", value, revision, false)).toBeNull();
  expect(readerConfigurationDraft("komga", { ...row, revision: "stale" })).toBeNull();
});
it("refuses URL secrets, malformed IDs, unsafe or duplicate mappings and invalid credentials", () => {
  for (const change of [
    { url: "https://user:secret@reader.example" },
    { url: "https://reader.example?key=secret" },
    { url: "file:///private" },
    { apiKey: "header\nvalue" },
    { userId: "../invalid" },
    { pathMappings: [{ mediarrPath: "relative", serverPath: "/books" }] },
    { pathMappings: [...draft().pathMappings, ...draft().pathMappings] },
  ])
    expect(buildReadingConfiguration("komga", { ...draft(), ...change }, null, false)).toBeNull();
  expect(
    buildReadingConfiguration("kavita", { ...draft(), userId: "12" }, null, false)
  ).not.toBeNull();
  expect(
    buildReadingConfiguration("kavita", { ...draft(), userId: "account" }, null, false)
  ).toBeNull();
});
it("requires precise creation and update acknowledgements", () => {
  expect(isReadingConfigurationAck({ id, revision }, null)).toBe(true);
  expect(isReadingConfigurationAck({ ok: true, revision }, id)).toBe(true);
  expect(isReadingConfigurationAck({ ok: true }, id)).toBe(false);
  expect(isReadingConfigurationAck({ id, revision: "unknown" }, null)).toBe(false);
});
it("keeps the library refresh off by default and round-trips the owner's choice", () => {
  expect(readerConfigurationDraft("kavita")?.refreshAfterImport).toBe(false);
  expect(buildReadingConfiguration("komga", draft(), null, false)?.settings.refreshAfterImport).toBe(false);
  const settings = buildReadingConfiguration("komga", { ...draft(), refreshAfterImport: true }, null, false)!.settings;
  expect(settings.refreshAfterImport).toBe(true);
  const row = { id, kind: "komga", name: "Reader", enabled: true, revision, settings: { ...settings, apiKey: "redacted" } };
  expect(readerConfigurationDraft("komga", row)?.refreshAfterImport).toBe(true);
  expect(readerConfigurationDraft("komga", { ...row, settings: { ...row.settings, refreshAfterImport: "yes" } })).toBeNull();
});
