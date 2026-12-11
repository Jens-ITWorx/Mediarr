import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { permissiveBroker } from "@mediarr/effects/testing";
import { SafeHttpClient } from "@mediarr/networking";
import { MediaCollectionsClient } from "./media-collections.js";

for (const kind of ["plex", "jellyfin"] as const) it(`uses the real ${kind} HTTP collection protocol with bounded exact IDs, fresh native state and capability checks`, async () => {
  const libraryId = kind === "plex" ? "1" : "1".repeat(32), first = kind === "plex" ? "42" : "4".repeat(32), second = kind === "plex" ? "43" : "5".repeat(32), collectionId = kind === "plex" ? "900" : "9".repeat(32), accountId = "7".repeat(32), serverId = "a".repeat(32);
  let title = "", members: string[] = [], lostAck = false;
  const mutations: { method: string; path: string }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture"), path = url.pathname;
    res.setHeader("content-type", "application/json");
    const json = (body: unknown, status = 200) => { res.statusCode = status; res.end(JSON.stringify(body)); };
    if (req.method === "GET") {
      if (path === "/identity") return json({ MediaContainer: { machineIdentifier: serverId } });
      if (path === "/library/sections") return json({ MediaContainer: { Directory: [{ key: libraryId, type: "movie" }] } });
      if (path === "/System/Info") return json({ Id: serverId });
      if (path === "/Users/Me") return json({ Id: accountId, Policy: { IsAdministrator: true } });
      if (path === "/Library/VirtualFolders") return json([{ ItemId: libraryId, CollectionType: "movies" }]);
      if (path === `/library/sections/${libraryId}/all`) return json({ MediaContainer: { offset: 0, size: 2, totalSize: 2, Metadata: [{ ratingKey: first, type: "movie", Guid: [{ id: "tmdb://11" }] }, { ratingKey: second, type: "movie", Guid: [{ id: "tmdb://22" }] }] } });
      if (path === "/Items") return json({ StartIndex: 0, TotalRecordCount: 2, Items: [{ Id: first, Type: "Movie", ProviderIds: { Tmdb: "11" } }, { Id: second, Type: "Movie", ProviderIds: { Tmdb: "22" } }] });
      if (path === `/library/metadata/${collectionId}`) return json({ MediaContainer: { Metadata: [{ ratingKey: collectionId, type: "collection", smart: false, librarySectionID: 1, subtype: "movie", title, addedAt: 1700000000 }] } });
      if (path === `/Users/${accountId}/Items/${collectionId}`) return json({ Id: collectionId, Type: "BoxSet", Name: title, DateCreated: "2026-11-16T12:00:00Z" });
      if (path === `/library/metadata/${collectionId}/children`) return json({ MediaContainer: { offset: 0, size: members.length, totalSize: members.length, Metadata: members.map(id => ({ ratingKey: id })) } });
      if (path === `/Users/${accountId}/Items`) return json({ StartIndex: 0, TotalRecordCount: members.length, Items: members.map(Id => ({ Id })) });
      return json({ error: "unknown fixture route" }, 404);
    }
    mutations.push({ method: req.method!, path });
    if (path === "/library/collections" || path === "/Collections") {
      title = url.searchParams.get(kind === "plex" ? "title" : "name")!;
      members = kind === "plex" ? url.searchParams.get("uri")!.split("/").at(-1)!.split(",") : url.searchParams.get("ids")!.split(",");
      return json(kind === "plex" ? { MediaContainer: { Metadata: [{ ratingKey: collectionId, type: "collection", title }] } } : { Id: collectionId });
    }
    if (req.method === "DELETE") members = members.filter(id => id !== (kind === "plex" ? path.split("/").at(-1) : url.searchParams.get("ids")));
    else members = [...new Set([...members, ...(kind === "plex" ? url.searchParams.get("uri")!.split("/").at(-1)!.split(",") : url.searchParams.get("ids")!.split(","))])];
    if (lostAck) { req.socket.destroy(); return; }
    return json({}, kind === "plex" ? 200 : 204);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); if (!address || typeof address === "string") throw new Error("No fixture address");
  const original = SafeHttpClient.prototype.request;
  const spy = vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(function(this: SafeHttpClient, url, options) {
    if (String(url) === "https://plex.tv/api/v2/user") return Promise.resolve({ statusCode: 200, headers: {}, body: Buffer.from("{\"id\":7}"), url: String(url), text: () => '{"id":7}', json: () => ({ id: 7 }) });
    return original.call(this, url, options);
  });
  try {
    const client = new MediaCollectionsClient(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }), kind, { url: `http://127.0.0.1:${address.port}`, token: "disposable-fixture-token", userId: accountId });
    const context = await client.context(libraryId, "movie"), grant = () => permissiveBroker().require("EXTERNAL_MUTATION", "media-collections.publish");
    expect(await client.catalog(context)).toEqual([{ id: first, tmdbId: "11" }, { id: second, tmdbId: "22" }]);
    expect(await client.write({ action: "create", context, title: "Mediarr controlled collection", itemIds: [first] }, grant)).toEqual({ id: collectionId });
    const initial = await client.read(context, collectionId); expect(initial.itemIds).toEqual([first]);
    await expect(client.write({ action: "add", expected: initial, itemIds: [second] }, () => permissiveBroker().require("EXTERNAL_READ", "media-collections.publish"))).rejects.toThrow("refused before transport"); expect(mutations).toHaveLength(1);
    await client.write({ action: "add", expected: initial, itemIds: [second] }, grant);
    await expect(client.write({ action: "remove", expected: initial, itemIds: [first] }, grant)).rejects.toThrow("refused before transport"); expect(mutations).toHaveLength(2);
    const current = await client.read(context, collectionId); expect(current.itemIds).toHaveLength(2);
    lostAck = true;
    await expect(client.write({ action: "remove", expected: current, itemIds: [first] }, grant)).rejects.toThrow();
    expect(mutations).toHaveLength(3); expect(members).toEqual([second]);
    expect(mutations.map(row => row.method)).toEqual(["POST", kind === "plex" ? "PUT" : "POST", "DELETE"]);
    expect(mutations.some(row => /refresh|trash|deleteMedia|play/.test(row.path))).toBe(false);
  } finally { spy.mockRestore(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
