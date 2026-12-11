import { describe, expect, it } from "vitest";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { SafeHttpClient } from "@mediarr/networking";
import { DelugeAdapter, infohashFromTorrentFile, type ClientConfig } from "./index.js";

const fileContent = Buffer.from("d4:infod4:name8:film.mkvee");
const hash = infohashFromTorrentFile(fileContent)!;
const label = "mediarr-captain-pilot";
const config = {
  id: "deluge",
  name: "Deluge",
  kind: "deluge",
  host: "deluge",
  port: 8112,
  useSsl: false,
  urlBase: null,
  username: null,
  password: null,
  apiKey: null,
  category: "radarr",
  settings: { createMissingCategories: true },
} satisfies ClientConfig;
const cap = () => mintTestCapability("ACQUISITION", "download.add");

function fixture(
  options: {
    existing?: boolean;
    badLabel?: boolean;
    files?: unknown;
    autoLabel?: boolean;
    noAcknowledgment?: boolean;
    lostResume?: boolean;
  } = {}
) {
  const calls: { method: string; params: unknown[] }[] = [];
  let category = "";
  let paused = true;
  const http = {
    request: async (_url: string, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body) as (typeof calls)[number];
      const call = { method, params };
      calls.push(call);
      const results: Record<string, unknown> = {
        "auth.login": true,
        "label.get_labels": [label, "radarr", "tv-sonarr", "imported"],
        "label.get_options": {
          apply_max: false,
          apply_queue: false,
          apply_move_completed: false,
          auto_add: options.autoLabel === true && params[0] === "radarr",
        },
        "core.get_session_state": options.existing ? [hash] : [],
        "core.add_torrent_file": options.noAcknowledgment ? null : hash,
        "core.get_torrent_status": {
          hash,
          paused,
          state: paused ? "Paused" : "Downloading",
          name: "film.mkv",
          label: category,
          save_path: "/Downloading",
          move_completed: false,
          is_auto_managed: false,
          remove_at_ratio: false,
          stop_at_ratio: false,
          files: options.files ?? [{ path: "film.mkv", size: 123 }],
        },
      };
      if (method === "label.set_torrent") category = options.badLabel ? "radarr" : label;
      if (method === "core.pause_torrent") paused = true;
      if (method === "core.resume_torrent") {
        paused = false;
        if (options.lostResume) throw new Error("network result lost after resume");
      }
      return {
        headers: { "set-cookie": "session=fake" },
        json: () => ({ result: results[method] ?? null }),
      };
    },
  } as unknown as SafeHttpClient;
  return {
    calls,
    adapter: new DelugeAdapter(http),
    changeCategory: (categoryValue: string) => {
      category = categoryValue;
    },
  };
}

const binding = {
  expectedInfohash: hash,
  expectedSavePath: "/Downloading",
  verifyMappedPaths: async (save: string, path: string, files: readonly string[]) =>
    save === "/Downloading" && path === "/Downloading/film.mkv" && files[0] === "film.mkv",
};

describe("scoped Deluge film pilot", () => {
  it("adds exactly once paused, assigns the dedicated native label and verifies before separate resume", async () => {
    const { calls, adapter } = fixture();
    await expect(
      adapter.addScopedFilmPilot(await cap(), config, { fileContent }, binding)
    ).resolves.toMatchObject({
      externalId: hash,
      category: label,
      paused: true,
      files: ["film.mkv"],
    });
    expect(calls.find((call) => call.method === "core.add_torrent_file")?.params[2]).toMatchObject({
      add_paused: true,
      download_location: "/Downloading",
      auto_managed: false,
    });
    expect(calls.filter((call) => call.method === "label.set_torrent")).toEqual([
      { method: "label.set_torrent", params: [hash, label] },
    ]);
    expect(calls.some((call) => call.method === "core.resume_torrent")).toBe(false);
    await adapter.resumeScopedFilmPilot(await cap(), config, binding);
    expect(calls.at(-1)).toEqual({ method: "core.resume_torrent", params: [[hash]] });
    await expect(adapter.verifyScopedFilmPilot(config, binding)).resolves.toMatchObject({
      paused: false,
    });
  });

  it("refuses to adopt or touch an already present hash", async () => {
    const { calls, adapter } = fixture({ existing: true });
    await expect(
      adapter.addScopedFilmPilot(await cap(), config, { fileContent }, binding)
    ).rejects.toMatchObject({ reason: "duplicate-hash", disposition: "not-submitted" });
    expect(
      calls.some((call) => /add_torrent|set_torrent|pause_torrent|resume_torrent/.test(call.method))
    ).toBe(false);
  });

  it("holds label drift and rejects polling/import witnesses for donor labels", async () => {
    const { calls, adapter, changeCategory } = fixture({ badLabel: true });
    await expect(
      adapter.addScopedFilmPilot(await cap(), config, { fileContent }, binding)
    ).rejects.toMatchObject({ reason: "label-mismatch", disposition: "paused", externalId: hash });
    expect(calls.some((call) => call.method === "core.resume_torrent")).toBe(false);
    changeCategory("imported");
    await expect(adapter.verifyScopedFilmPilot(config, binding)).rejects.toMatchObject({
      reason: "label-mismatch",
    });
  });

  it("refuses non-film native inventory without assigning a label or resuming", async () => {
    const { calls, adapter } = fixture({ files: [{ path: "../film.mkv", size: 123 }] });
    await expect(
      adapter.addScopedFilmPilot(await cap(), config, { fileContent }, binding)
    ).rejects.toMatchObject({ reason: "unsafe-files", disposition: "paused" });
    expect(calls.some((call) => /set_torrent|resume_torrent/.test(call.method))).toBe(false);
  });

  it("refuses ambiguous torrent input and the wrong operation grant before Deluge contact", async () => {
    const { calls, adapter } = fixture();
    await expect(
      adapter.addScopedFilmPilot(
        await cap(),
        config,
        { fileContent: Buffer.concat([fileContent, Buffer.from("junk")]) },
        binding
      )
    ).rejects.toMatchObject({ reason: "torrent-file-hash-mismatch", disposition: "not-submitted" });
    const special = Buffer.from("d4:infod4:attr1:l4:name8:film.mkvee");
    await expect(
      adapter.addScopedFilmPilot(
        await cap(),
        config,
        { fileContent: special },
        {
          ...binding,
          expectedInfohash: infohashFromTorrentFile(special)!,
        }
      )
    ).rejects.toMatchObject({ reason: "torrent-file-hash-mismatch", disposition: "not-submitted" });
    const wrong = await mintTestCapability("ACQUISITION", "download.grab");
    await expect(adapter.resumeScopedFilmPilot(wrong, config, binding)).rejects.toThrow(
      "download.add"
    );
    expect(calls).toEqual([]);
  });

  it("refuses an active donor auto-label rule before adding the torrent", async () => {
    const { calls, adapter } = fixture({ autoLabel: true });
    await expect(
      adapter.addScopedFilmPilot(await cap(), config, { fileContent }, binding)
    ).rejects.toMatchObject({
      reason: "native-auto-label-unverified",
      disposition: "not-submitted",
    });
    expect(calls.some((call) => /add_torrent|set_torrent/.test(call.method))).toBe(false);
  });

  it("reports an unacknowledged add without labelling, pausing, or adopting the hash", async () => {
    const { calls, adapter } = fixture({ noAcknowledgment: true });
    await expect(
      adapter.addScopedFilmPilot(await cap(), config, { fileContent }, binding)
    ).rejects.toMatchObject({
      reason: "native-add-identity-unconfirmed",
      disposition: "submission-unknown",
    });
    expect(calls.some((call) => /set_torrent|pause_torrent|resume_torrent/.test(call.method))).toBe(
      false
    );
  });

  it("attempts one scoped hold after an indeterminate resume without replaying it", async () => {
    const { calls, adapter } = fixture({ lostResume: true });
    await adapter.addScopedFilmPilot(await cap(), config, { fileContent }, binding);
    await expect(adapter.resumeScopedFilmPilot(await cap(), config, binding)).rejects.toMatchObject(
      { reason: "native-resume-unconfirmed", disposition: "paused" }
    );
    expect(calls.filter((call) => /resume_torrent|pause_torrent/.test(call.method))).toEqual([
      { method: "core.resume_torrent", params: [[hash]] },
      { method: "core.pause_torrent", params: [[hash]] },
    ]);
  });
});
