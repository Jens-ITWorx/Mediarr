import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { appFromImage, discoverArrApps, parseContainers } from "./dockerDiscovery.js";

describe("SN066 *arr discovery through a read-only Docker proxy", () => {
  it("recognises the usual images and nothing else", () => {
    expect(appFromImage("lscr.io/linuxserver/radarr:latest")).toBe("radarr");
    expect(appFromImage("hotio/sonarr@sha256:abc")).toBe("sonarr");
    expect(appFromImage("ghcr.io/example/prowlarr-nightly")).toBe("prowlarr");
    expect(appFromImage("binhex/arch-radarr")).toBe("radarr");
    expect(appFromImage("lscr.io/linuxserver/mylar3:latest")).toBe("mylar");
    expect(appFromImage("ghcr.io/hotio/lidarr:pr-plugins")).toBe("lidarr");
    expect(appFromImage("jellyfin/jellyfin")).toBeNull();
    expect(appFromImage("mediarr")).toBeNull();
  });

  it("suggests the container address and the published port of the app's own port", () => {
    const apps = parseContainers([
      {
        Names: ["/radarr"],
        Image: "lscr.io/linuxserver/radarr",
        State: "running",
        Ports: [{ PrivatePort: 7878, PublicPort: 7878, Type: "tcp" }],
      },
      { Names: ["/plex"], Image: "plexinc/pms-docker", State: "running", Ports: [] },
      { Names: ["/bad name!"], Image: "linuxserver/sonarr", State: "running", Ports: [] },
      { Names: ["/sonarr"], Image: "linuxserver/sonarr", State: "exited", Ports: [] },
    ]);
    expect(apps).toEqual([
      { app: "radarr", container: "radarr", image: "lscr.io/linuxserver/radarr", running: true, internalUrl: "http://radarr:7878", publishedPort: 7878 },
      { app: "sonarr", container: "sonarr", image: "linuxserver/sonarr", running: false, internalUrl: "http://sonarr:8989", publishedPort: null },
    ]);
  });

  it("is unavailable without a configured proxy and reads only the containers list", async () => {
    expect(await discoverArrApps(null)).toEqual({ available: false });
    const urls: string[] = [];
    const http: HttpRequester = {
      async request(url) {
        urls.push(String(url));
        return { statusCode: 200, headers: {}, body: Buffer.alloc(0), url: String(url), text: () => "", json: () => [] };
      },
    };
    expect(await discoverArrApps("http://docker-proxy:2375", http)).toEqual({ available: true, apps: [] });
    expect(urls).toEqual(["http://docker-proxy:2375/containers/json?all=1"]);
  });
});
