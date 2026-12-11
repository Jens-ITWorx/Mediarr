import { expect, it } from "vitest";
import { clientNetworkPayload, currentClientNetworkObservation, emptyClientNetworkDraft, matchesClientNetworkReceipt, readClientNetworkView } from "./client-network-observation.js";
const networkFixture = () => ({ config: { ...emptyClientNetworkDraft(), enabled: true, endpoint: "https://probe.example", expectedProcessName: "qbittorrent-nox", expectedCidrs: ["8.8.8.0/24"] }, clientBinding: "a".repeat(64), tokenPresent: true, observation: { checkedAt: new Date().toISOString(), status: "policy-matched" as const, reason: "expected-ranges" as const, scope: "client-network-namespace" as const, ipv4: "8.8.8.8", ipv6: null, ipv6Disabled: true } });
it("retains credentials only by omission and rejects credential URLs and enabled configuration without a credential", () => {
  const fixture = networkFixture();
  expect(clientNetworkPayload(fixture.config, "", true)).toEqual({ config: fixture.config });
  expect(clientNetworkPayload(fixture.config, "", false)).toBeNull();
  expect(clientNetworkPayload({ ...fixture.config, endpoint: "https://probe.example?token=secret" }, "", true)).toBeNull();
  expect(clientNetworkPayload({ ...fixture.config, endpoint: "http://probe.example" }, "", true)).toBeNull();
  expect(clientNetworkPayload(fixture.config, "short", true)).toBeNull();
  expect(clientNetworkPayload(emptyClientNetworkDraft(), "", false)).toEqual({ config: emptyClientNetworkDraft() });
  const expected = clientNetworkPayload(fixture.config, "", true)!;
  expect(matchesClientNetworkReceipt(fixture, expected)).toBe(true);
  expect(matchesClientNetworkReceipt({ ...fixture, config: { ...fixture.config, enabled: false } }, expected)).toBe(false);
  expect(matchesClientNetworkReceipt({ ...fixture, config: null }, expected)).toBe(false);
});
it("never presents stale, future, invalid or disabled evidence as a current policy match", () => {
  const fixture = networkFixture(), now = Date.parse(fixture.observation.checkedAt);
  expect(readClientNetworkView(fixture)).not.toBeNull();
  expect(currentClientNetworkObservation(fixture, now).status).toBe("policy-matched");
  expect(currentClientNetworkObservation(fixture, now + 600_001).status).toBe("unknown");
  expect(currentClientNetworkObservation(fixture, now - 1).ipv4).toBeNull();
  expect(currentClientNetworkObservation({ ...fixture, config: null }, now).status).toBe("unknown");
  expect(currentClientNetworkObservation({ ...fixture, config: { ...fixture.config, enabled: false } }, now).status).toBe("disabled");
  expect(readClientNetworkView({ ...fixture, clientBinding: "wrong" })).toBeNull();
  expect(readClientNetworkView({ ...fixture, observation: { ...fixture.observation, status: "safe" } })).toBeNull();
});
