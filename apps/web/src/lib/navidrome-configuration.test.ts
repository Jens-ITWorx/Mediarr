import { expect, it } from "vitest";
import { buildNavidromeConfiguration, navidromeDraft } from "./navidrome-configuration.js";
const revision = "a".repeat(64),
  id = "11111111-2222-4333-8444-555555555555",
  noSecrets = { apiKey: false, password: false };
function draft() {
  return {
    ...navidromeDraft()!,
    url: "https://music.example/subpath",
    userId: "household",
    clientName: "existing-client",
    playerId: "existing_player-1",
    apiKey: "secret",
  };
}
it("requires explicitly configured existing username, client and player rather than creating defaults", () => {
  expect(navidromeDraft()?.clientName).toBe("");
  expect(navidromeDraft()?.playerId).toBe("");
  expect(buildNavidromeConfiguration(draft(), null, noSecrets)).not.toBeNull();
  for (const patch of [
    { userId: "" },
    { playerId: "" },
    { clientName: "" },
    { playerId: "../bad" },
  ])
    expect(buildNavidromeConfiguration({ ...draft(), ...patch }, null, noSecrets)).toBeNull();
});
it("omits preserved credentials and submits only the explicitly chosen mode", () => {
  const value = buildNavidromeConfiguration(
    { ...draft(), apiKey: "", password: "must-not-send" },
    revision,
    { apiKey: true, password: false }
  );
  expect(value?.expectedRevision).toBe(revision);
  expect(value?.settings).not.toHaveProperty("apiKey");
  expect(value?.settings).not.toHaveProperty("password");
  expect(
    buildNavidromeConfiguration(
      { ...draft(), apiKey: "", authMode: "password", password: "" },
      revision,
      { apiKey: true, password: false }
    )
  ).toBeNull();
  expect(
    buildNavidromeConfiguration(
      { ...draft(), authMode: "password", password: "new password" },
      revision,
      noSecrets
    )?.settings
  ).toHaveProperty("password", "new password");
});
it("keeps readback secrets out of editor drafts and requires a current revision", () => {
  const row = {
    id,
    kind: "navidrome",
    name: "Music",
    enabled: true,
    revision,
    settings: {
      url: "https://music.example",
      userId: "household",
      apiKey: "redacted",
      password: "redacted",
      playerId: "player",
      clientName: "client",
      authMode: "password",
    },
  };
  const value = navidromeDraft(row)!;
  expect(value.apiKey).toBe("");
  expect(value.password).toBe("");
  expect(value.authMode).toBe("password");
  expect(navidromeDraft({ ...row, revision: "invalid" })).toBeNull();
});
it("refuses source URL secrets, invalid credential headers, excessive names and duplicate mappings", () => {
  for (const patch of [
    { url: "https://music.example?token=secret" },
    { url: "https://user:pass@music.example" },
    { apiKey: "bad\nheader" },
    { name: "x".repeat(81) },
    { pathMappings: [{ mediarrPath: "relative", serverPath: "/music" }] },
    {
      pathMappings: [
        { mediarrPath: "/music", serverPath: "/one" },
        { mediarrPath: "/music", serverPath: "/two" },
      ],
    },
  ])
    expect(buildNavidromeConfiguration({ ...draft(), ...patch }, null, noSecrets)).toBeNull();
});
