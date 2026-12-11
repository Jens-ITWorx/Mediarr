import { SafeHttpClient, type HttpRequester } from "@mediarr/networking";

/**
 * SN066 (owner decision 2026-11-11): suggest existing *arr apps from the containers on this host.
 * Reads the containers list from an operator-provided read-only Docker socket proxy (never the
 * socket itself: a socket mounted read-only still accepts every API call). No LAN scan; each
 * suggestion is only filled into the form, and the operator confirms it.
 */
export const DISCOVERABLE_APPS = ["radarr", "sonarr", "lidarr", "prowlarr", "bazarr", "mylar", "readarr", "whisparr"] as const;
export type DiscoverableApp = (typeof DISCOVERABLE_APPS)[number];

/** The usual internal port per app, used to pick the right published port. */
const DEFAULT_PORT: Record<DiscoverableApp, number> = {
  radarr: 7878,
  sonarr: 8989,
  lidarr: 8686,
  prowlarr: 9696,
  bazarr: 6767,
  mylar: 8090,
  readarr: 8787,
  whisparr: 6969,
};

export interface DiscoveredApp {
  app: DiscoverableApp;
  container: string;
  image: string;
  running: boolean;
  /** reachable by container name on a shared Docker network */
  internalUrl: string | null;
  /** host port published for the app's own port, when any */
  publishedPort: number | null;
}

interface DockerContainer {
  Names?: unknown;
  Image?: unknown;
  State?: unknown;
  Ports?: { PrivatePort?: unknown; PublicPort?: unknown; Type?: unknown }[];
}

export function appFromImage(image: string): DiscoverableApp | null {
  const name = image.toLowerCase().split("@")[0]!.split(":")[0]!.split("/").at(-1)!;
  // "radarr", "arch-radarr" (binhex), "sonarr-4k", "mylar3": the app name as a whole word, with an
  // optional trailing version digit
  return DISCOVERABLE_APPS.find((app) => new RegExp(`(?:^|-)${app}[0-9]?(?:-|$)`).test(name)) ?? null;
}

export function parseContainers(body: unknown): DiscoveredApp[] {
  if (!Array.isArray(body)) return [];
  const out: DiscoveredApp[] = [];
  for (const raw of body.slice(0, 500) as DockerContainer[]) {
    const image = typeof raw?.Image === "string" ? raw.Image.slice(0, 256) : "";
    const app = image ? appFromImage(image) : null;
    if (!app) continue;
    const names = Array.isArray(raw.Names) ? raw.Names.filter((name): name is string => typeof name === "string") : [];
    const container = (names[0] ?? "").replace(/^\//, "").slice(0, 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) continue;
    const ports = Array.isArray(raw.Ports) ? raw.Ports : [];
    const own = ports.find((port) => port?.PrivatePort === DEFAULT_PORT[app] && port?.Type === "tcp");
    const internalPort = typeof own?.PrivatePort === "number" ? own.PrivatePort : DEFAULT_PORT[app];
    out.push({
      app,
      container,
      image,
      running: raw.State === "running",
      internalUrl: `http://${container}:${internalPort}`,
      publishedPort: typeof own?.PublicPort === "number" ? own.PublicPort : null,
    });
  }
  return out.sort((a, b) => a.app.localeCompare(b.app) || a.container.localeCompare(b.container));
}

export async function discoverArrApps(
  discoveryUrl: string | null | undefined,
  http?: HttpRequester
): Promise<{ available: false } | { available: true; apps: DiscoveredApp[] }> {
  if (!discoveryUrl) return { available: false };
  const base = new URL(discoveryUrl);
  const client = http ?? new SafeHttpClient({ allowPrivateHosts: [base.hostname] });
  const res = await client.request(`${base.origin}/containers/json?all=1`, {
    headers: { accept: "application/json" },
    timeoutMs: 5_000,
    maxResponseBytes: 2 * 1024 * 1024,
  });
  return { available: true, apps: parseContainers(res.json()) };
}
