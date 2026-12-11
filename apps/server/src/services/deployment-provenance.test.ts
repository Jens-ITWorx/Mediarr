import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = new URL("../../../../", import.meta.url);
const docker = readFileSync(new URL("Dockerfile", root), "utf8");
const compose = parse(readFileSync(new URL("docker-compose.unraid.yml", root), "utf8"));
const captainPilot = parse(readFileSync(new URL("docker-compose.captain-pilot.yml", root), "utf8"));

describe("Unraid deployment provenance", () => {
  it("requires all five Mediarr release metadata values", () => {
    const args = compose.services.mediarr.build.args;
    for (const argument of [
      "MEDIARR_REVISION", "MEDIARR_SOURCE_TREE", "MEDIARR_IMAGE_VERSION",
      "MEDIARR_BUILD_DATE", "MEDIARR_SOURCE",
    ]) {
      expect(args[argument], argument).toMatch(new RegExp(`^\\$\\{${argument}:\\?[^}]+\\}$`));
    }
    expect(compose.services.mediarr.image).toBe("mediarr-independent:${MEDIARR_REVISION:?MEDIARR_REVISION is required}");
  });

  it("binds strict OCI labels while preserving the distinct application version", () => {
    for (const [label, argument] of Object.entries({
      revision: "MEDIARR_REVISION",
      "source-tree": "MEDIARR_SOURCE_TREE",
      version: "MEDIARR_IMAGE_VERSION",
      created: "MEDIARR_BUILD_DATE",
      source: "MEDIARR_SOURCE",
    }))
      expect(docker).toContain(`org.opencontainers.image.${label}="${"${"}${argument}}"`);
    expect(docker).toContain("ARG MEDIARR_IMAGE_VERSION=${MEDIARR_VERSION}");
    expect(docker).toContain("MEDIARR_VERSION=${MEDIARR_VERSION}");
    expect(docker).toContain('"${MEDIARR_REVISION}" "${MEDIARR_VERSION}"');
    expect(docker).toContain("${MEDIARR_BUILD_DATE:-$(date -u");
  });

  it("keeps the standard media and download mounts read-only", () => {
    const service = compose.services.mediarr;
    const args = Object.keys(service.build.args);
    expect(args).toHaveLength(5);
    expect(service.environment.MEDIARR_MEDIA_ROOTS_READ_ONLY).toBe("1");
    for (const mount of service.volumes) {
      if (typeof mount === "string") {
        if (!mount.startsWith("mediarr_config:")) expect(mount).toMatch(/:ro$/);
      } else {
        expect(mount.read_only).toBe(true);
      }
    }
    expect(service.container_name).toBe("mediarr");
    expect(service.volumes).toHaveLength(12);
  });

  it("declares only the optional Captain Fantastic child bind as writable", () => {
    expect(captainPilot).toEqual({
      services: {
        mediarr: {
          environment: { MEDIARR_CAPTAIN_PILOT_WRITES: "1" },
          volumes: [
            {
              type: "bind",
              source: "${MEDIARR_MOVIES_HOST:-/mnt/user/ExampleMedia/Films}/Captain Fantastic (2016)",
              target: "/Films/Captain Fantastic (2016)",
              read_only: false,
              bind: { create_host_path: false },
            },
          ],
        },
      },
    });
    const deployed = compose.services.mediarr;
    const enabled = deployed.environment.MEDIARR_CAPTAIN_PILOT_WRITES;
    expect([undefined, "1"]).toContain(enabled);
    const leaf = captainPilot.services.mediarr.volumes[0];
    expect(deployed.volumes.filter((mount: unknown) =>
      typeof mount === "object" && mount !== null && "target" in mount && mount.target === leaf.target
    )).toEqual(enabled === "1" ? [leaf] : []);
    expect(deployed.environment.MEDIARR_MEDIA_ROOTS_READ_ONLY).toBe("1");
  });
});
