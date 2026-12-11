import { describe, expect, it } from "vitest";
import { diagnoseDownloadClients, runsInContainer, type ClientConfigRow } from "./services/downloadClientFindings.js";

/**
 * Download-client configuration truth (master TODO 181–183): the live install carried two Deluge
 * rows on one endpoint, a qBittorrent entry on localhost:8080 (which inside the container is Mediarr
 * itself) and a disabled SABnzbd on another subnet. Each of those must be a named, actionable finding.
 */
function row(over: Partial<ClientConfigRow> & { id: string }): ClientConfigRow {
  return { name: over.id, kind: "deluge", enabled: true, host: "192.168.50.10", port: 8112, useSsl: false, urlBase: null, ...over };
}

describe("download-client findings", () => {
  const rows: ClientConfigRow[] = [
    row({ id: "deluge-a", name: "Deluge", kind: "deluge" }),
    row({ id: "deluge-b", name: "Deluge (migrated)", kind: "deluge" }),
    row({ id: "qbit", name: "qBittorrent", kind: "qbittorrent", host: "localhost", port: 8080 }),
    row({ id: "sab", name: "SABnzbd", kind: "sabnzbd", host: "192.168.1.20", port: 8080, enabled: false }),
  ];

  it("flags duplicate endpoints, loopback inside a container, stale subnets and untested clients", () => {
    const findings = diagnoseDownloadClients(rows, { inContainer: true, testedIds: new Set(["deluge-a"]) });
    const codes = (id: string) => (findings.get(id) ?? []).map((f) => f.code).sort();
    expect(codes("deluge-a")).toEqual(["duplicate-endpoint"]);
    expect(codes("deluge-b")).toEqual(["duplicate-endpoint", "never-tested"]);
    expect(findings.get("deluge-a")![0]).toMatchObject({ severity: "warning", related: ["deluge-b"] });
    expect(findings.get("deluge-a")![0]!.message).toContain("Deluge (migrated)");
    expect(codes("qbit")).toEqual(["localhost-in-container", "never-tested"]);
    expect(findings.get("qbit")!.find((f) => f.code === "localhost-in-container")!.message).toContain("host.docker.internal");
    // disabled: the subnet note is informational and no "never tested" nag
    expect(codes("sab")).toEqual(["unusual-subnet"]);
    expect(findings.get("sab")![0]).toMatchObject({ severity: "info" });
  });

  it("does not flag loopback outside a container and downgrades a duplicate whose twin is disabled", () => {
    const findings = diagnoseDownloadClients(
      [row({ id: "a", name: "A" }), row({ id: "b", name: "B", enabled: false }), row({ id: "q", kind: "qbittorrent", host: "127.0.0.1", port: 8080 })],
      { inContainer: false, testedIds: new Set(["a", "q"]) }
    );
    expect(findings.get("a")).toEqual([expect.objectContaining({ code: "duplicate-endpoint", severity: "info" })]);
    expect(findings.get("q")).toBeUndefined();
  });

  it("treats the environment override as authoritative", () => {
    expect(runsInContainer({ MEDIARR_IN_CONTAINER: "1" })).toBe(true);
    expect(runsInContainer({ MEDIARR_IN_CONTAINER: "false" })).toBe(false);
  });
});
