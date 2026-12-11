import { describe, expect, it } from "vitest";
import {
  readHomeAssistantMqtt,
  readMqttSensors,
  mqttFields,
  mqttSettingsRequest,
  type HomeAssistantMqttSettings,
} from "./home-assistant-mqtt.js";
const base: HomeAssistantMqttSettings = {
  revision: "a".repeat(64),
  enabled: false,
  host: "broker.local",
  port: 8883,
  tls: true,
  username: "account",
  passwordConfigured: true,
  deviceId: `mediarr_${"1".repeat(32)}`,
  lastPublication: null,
};
describe("Home Assistant MQTT settings and aggregate contracts", () => {
  it("accepts a known default-off configuration without inventing a broker or stored password", () => {
    const v = readHomeAssistantMqtt({
      ...base,
      host: "",
      username: null,
      passwordConfigured: false,
      deviceId: null,
    });
    expect(v?.enabled).toBe(false);
    expect(v?.deviceId).toBeNull();
    expect(readHomeAssistantMqtt({ ...base, deviceId: null })).toBeNull();
  });
  it("refuses a secret-bearing readback and contradictory receipt metadata", () => {
    expect(readHomeAssistantMqtt({ ...base, password: "must-not-enter-query-cache" })).toBeNull();
    expect(
      readHomeAssistantMqtt({
        ...base,
        lastPublication: {
          configRevision: base.revision,
          attemptedAt: "2026-11-16T12:00:00Z",
          state: "acknowledged",
          acknowledgedAt: null,
        },
      })
    ).toBeNull();
    expect(
      readHomeAssistantMqtt({
        ...base,
        lastPublication: {
          configRevision: "b".repeat(64),
          attemptedAt: "2026-11-16T12:00:00Z",
          state: "unknown",
          acknowledgedAt: null,
        },
      })?.lastPublication?.state
    ).toBe("unknown");
  });
  it("omits an unchanged password and requires explicit reentry for every connection identity change", () => {
    const draft = mqttFields(base);
    expect(mqttSettingsRequest(base, draft, "", false)).not.toHaveProperty("password");
    for (const change of [
      { host: "other.local" },
      { port: "1883" },
      { tls: false },
      { username: "other" },
    ]) {
      expect(mqttSettingsRequest(base, { ...draft, ...change }, "", false)).toBeNull();
      expect(
        mqttSettingsRequest(base, { ...draft, ...change }, "replacement", false)?.password
      ).toBe("replacement");
    }
  });
  it("separates empty-input preservation from an explicit clear and rejects ambiguous credential intents", () => {
    const draft = mqttFields(base);
    expect(mqttSettingsRequest(base, draft, "", true)?.password).toBe("");
    expect(mqttSettingsRequest(base, draft, "replacement", true)).toBeNull();
    expect(mqttSettingsRequest(base, { ...draft, username: "" }, "replacement", false)).toBeNull();
    expect(mqttSettingsRequest(base, { ...draft, username: "" }, "", true)?.username).toBeNull();
  });
  it("rebases onto the current revision without silently restoring an old connection's stored secret", () => {
    const newer = { ...base, host: "new.local", revision: "b".repeat(64) },
      retained = mqttFields(base);
    expect(mqttSettingsRequest(newer, retained, "", false)).toBeNull();
    expect(mqttSettingsRequest(newer, retained, "explicit-new-secret", false)).toMatchObject({
      host: "broker.local",
      expectedRevision: newer.revision,
      password: "explicit-new-secret",
    });
    expect(
      mqttSettingsRequest(base, { ...retained, host: "https://broker.local/path" }, "", false)
    ).toBeNull();
    expect(mqttSettingsRequest(base, { ...retained, port: "0" }, "", false)).toBeNull();
  });
  it("keeps qualified zeros distinct from missing observations and rejects extra private aggregate fields", () => {
    const raw = {
      sensors: { activeDownloads: 0, freeSpaceBytes: null, attention: 0, newTitlesToday: 1 },
      observedAt: "2026-11-16T12:00:00Z",
      freeSpacePolicy: "minimum-current-root",
      newTitlesDay: "UTC",
      stateExpirySeconds: 180,
    };
    expect(readMqttSensors(raw)?.sensors).toEqual(raw.sensors);
    expect(
      readMqttSensors({ ...raw, sensors: { ...raw.sensors, titles: ["private"] } })
    ).toBeNull();
    expect(readMqttSensors({ ...raw, freeSpacePolicy: "sum-volumes" })).toBeNull();
    expect(readMqttSensors({ ...raw, sensors: { ...raw.sensors, freeSpaceBytes: -1 } })).toBeNull();
  });
});
