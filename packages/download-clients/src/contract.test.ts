import { describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { BlackholeAdapter } from "./blackhole.js";
import { Aria2Adapter } from "./aria2.js";
import { FloodAdapter } from "./flood.js";
import { RealDebridAdapter } from "./realdebrid.js";
import { GetComicsAdapter } from "./getcomics.js";
import { DelugeAdapter } from "./deluge.js";
import { NzbgetAdapter } from "./nzbget.js";
import { QBittorrentAdapter } from "./qbittorrent.js";
import { SabnzbdAdapter } from "./sabnzbd.js";
import { TransmissionAdapter } from "./transmission.js";
import {
  CAPABILITY_KEYS,
  CAPABILITY_LABEL,
  CAPABILITY_METHOD,
  type ClientCapabilities,
  type DownloadClientAdapter,
} from "./types.js";

/**
 * §17 — the GENERIC adapter contract suite. It runs against every adapter, so a new client cannot
 * join the registry with a capability table that lies.
 *
 * The whole point of the capability model is that callers and the UI branch on capabilities instead
 * of on `kind`. That is only safe if the table matches reality in BOTH directions:
 *
 *   - a capability declared true but not implemented → a control that is offered and then throws;
 *   - a method implemented but declared false → a capability the product silently never uses.
 *
 * Both are checked here for every adapter, along with the invariants that are true of any client
 * (protocol coherence, no destructive default, deterministic identity handling).
 */

const http = new SafeHttpClient({ allowPrivateHosts: ["*"] });

const ADAPTERS: DownloadClientAdapter[] = [
  new QBittorrentAdapter(http),
  new TransmissionAdapter(http),
  new DelugeAdapter(http),
  new SabnzbdAdapter(http),
  new NzbgetAdapter(http),
  new BlackholeAdapter(),
  new Aria2Adapter(http),
  new FloodAdapter(http),
  new RealDebridAdapter(http),
  new GetComicsAdapter(http),
];

describe("download client adapter contract", () => {
  it("covers every registered adapter kind exactly once", () => {
    const kinds = ADAPTERS.map((a) => a.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
    // If a new adapter is added to the package, it belongs in this list — otherwise it ships
    // without any contract coverage at all.
    expect(kinds.sort()).toEqual(
      [
        "blackhole",
        "deluge",
        "nzbget",
        "qbittorrent",
        "sabnzbd",
        "transmission",
        "aria2",
        "realdebrid",
        "getcomics",
        "flood",
      ].sort()
    );
  });

  for (const adapter of ADAPTERS) {
    describe(adapter.kind, () => {
      const caps = adapter.capabilities as ClientCapabilities;

      it("declares the complete canonical capability table", () => {
        for (const key of CAPABILITY_KEYS) {
          expect(typeof caps[key], `${adapter.kind}.${key}`).toBe("boolean");
        }
        expect(["torrent", "usenet", "direct"]).toContain(caps.protocol);
        expect(Array.isArray(caps.supportedFilePriorities)).toBe(true);
        expect(
          Object.keys(caps.filePriorityNormalization).every((priority) =>
            ["skip", "low", "normal", "high"].includes(priority)
          )
        ).toBe(true);
        // every capability has display copy, so the UI never has to invent a label
        for (const key of CAPABILITY_KEYS) expect(CAPABILITY_LABEL[key]).toBeTruthy();
      });

      it("implements everything it claims", () => {
        for (const [key, method] of Object.entries(CAPABILITY_METHOD)) {
          if (!caps[key as keyof ClientCapabilities]) continue;
          expect(
            typeof (adapter as unknown as Record<string, unknown>)[method as string],
            `${adapter.kind} declares ${key} but does not implement ${method}`
          ).toBe("function");
        }
      });

      it("claims everything it implements", () => {
        for (const [key, method] of Object.entries(CAPABILITY_METHOD)) {
          const implemented =
            typeof (adapter as unknown as Record<string, unknown>)[method as string] === "function";
          if (!implemented) continue;
          expect(
            caps[key as keyof ClientCapabilities],
            `${adapter.kind} implements ${method} but declares ${key} false — the product would never use it`
          ).toBe(true);
        }
      });

      it("keeps resume paired with pause", () => {
        // A client you can stop but not start again is a trap, so the two travel together.
        const hasPause = typeof (adapter as { pause?: unknown }).pause === "function";
        const hasResume = typeof (adapter as { resume?: unknown }).resume === "function";
        expect(hasPause).toBe(hasResume);
        expect(hasPause).toBe(caps.supportsPause);
      });

      it("does not claim torrent-only capabilities on a usenet client", () => {
        if (caps.protocol !== "usenet") return;
        // Seeding, trackers and announces do not exist on usenet; claiming them would put dead
        // controls in front of an operator.
        expect(caps.supportsSeedingState).toBe(false);
        expect(caps.supportsSeedPolicy).toBe(false);
        expect(caps.supportsSeedPolicyRemoval).toBe(false);
        expect(caps.reportsTrackers).toBe(false);
        expect(caps.supportsReannounce).toBe(false);
      });

      it("never claims destructive seeding removal without the seed policy behind it", () => {
        if (caps.supportsSeedPolicyRemoval) expect(caps.supportsSeedPolicy).toBe(true);
      });

      it("never claims data deletion without removal", () => {
        if (caps.supportsRemoveWithData) expect(caps.supportsRemove).toBe(true);
      });

      it("never claims a category change without categories", () => {
        if (caps.supportsSetCategory) expect(caps.supportsCategories).toBe(true);
      });

      it("can list files whenever it can prioritize them", () => {
        // Choosing which files to skip is impossible without seeing them first.
        if (caps.supportsFilePriorities) expect(caps.reportsFiles).toBe(true);
        if (caps.supportsFilePriorities)
          expect(caps.supportedFilePriorities.length).toBeGreaterThan(0);
        else expect(caps.supportedFilePriorities).toHaveLength(0);
      });
    });
  }

  it("exposes a capability matrix that distinguishes the clients it describes", () => {
    // A model where every adapter answers identically would be decoration, not a model.
    const signatures = ADAPTERS.map((a) =>
      CAPABILITY_KEYS.map((k) => ((a.capabilities as ClientCapabilities)[k] ? "1" : "0")).join("")
    );
    expect(new Set(signatures).size).toBeGreaterThan(3);
  });
});
