import { describe, expect, it } from "vitest";
import { integrationStatus, recordIntegrationHealth } from "./integrationStatus.js";

const at = (minute: number) => `2026-10-23T10:${String(minute).padStart(2, "0")}:00.000Z`;

describe("uniform integration status (TODO 318)", () => {
  it("keeps the last success and failure across checks and classifies auth", () => {
    const first = recordIntegrationHealth(
      null,
      { ok: true, version: "1.2", checkedAt: at(0) },
      41.6
    );
    expect(first).toMatchObject({
      latencyMs: 42,
      auth: "ok",
      lastSuccessAt: at(0),
      lastFailureAt: null,
    });
    const rejected = recordIntegrationHealth(
      first,
      { ok: false, detail: "reachable but token rejected", checkedAt: at(5) },
      12
    );
    expect(rejected).toMatchObject({
      auth: "rejected",
      lastSuccessAt: at(0),
      lastFailureAt: at(5),
    });
    const status = integrationStatus({
      kind: "jellyfin",
      enabled: 1,
      last_health: JSON.stringify(rejected),
      last_health_at: at(5),
    });
    expect(status).toMatchObject({
      state: "auth-failed",
      auth: "rejected",
      latencyMs: 12,
      lastSuccessAt: at(0),
      lastFailureAt: at(5),
    });
    expect(status.capabilities).toContain("targeted refresh");
    const down = recordIntegrationHealth(
      rejected,
      { ok: false, detail: "unreachable: ECONNREFUSED", checkedAt: at(9) },
      3
    );
    expect(
      integrationStatus({
        kind: "jellyfin",
        enabled: 1,
        last_health: JSON.stringify(down),
        last_health_at: at(9),
      })
    ).toMatchObject({
      state: "failing",
      auth: "unknown",
      lastFailureAt: at(9),
      lastSuccessAt: at(0),
    });
  });

  it("reads legacy health rows, untested and disabled integrations", () => {
    expect(
      integrationStatus({
        kind: "tdarr",
        enabled: 1,
        last_health: JSON.stringify({ ok: true, checkedAt: at(1) }),
        last_health_at: at(1),
      })
    ).toMatchObject({ state: "healthy", auth: "ok", latencyMs: null, lastSuccessAt: at(1) });
    expect(
      integrationStatus({ kind: "seerr", enabled: 1, last_health: null, last_health_at: null })
    ).toMatchObject({
      state: "unknown",
      checkedAt: null,
    });
    expect(
      integrationStatus({ kind: "plex", enabled: 0, last_health: "not json", last_health_at: null })
        .state
    ).toBe("disabled");
  });
});
