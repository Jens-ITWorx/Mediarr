import { afterEach, expect, it, vi } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { MediaServerClient } from "./mediaservers.js";

afterEach(() => { vi.restoreAllMocks(); });
it("verifies draft library responses with bounded reads, including legitimate empty libraries", async () => {
  const http = new SafeHttpClient({ allowPrivateHosts: [] });
  const request = vi.spyOn(http, "request");
  const respond = (statusCode: number, body: unknown) =>
    request.mockResolvedValueOnce({ statusCode, json: () => body } as Awaited<ReturnType<SafeHttpClient["request"]>>);
  const draft = { url: "https://media.example", token: "fixture-token" };
  const plex = new MediaServerClient(http, "plex", draft);
  respond(302, { MediaContainer: { size: 0 } });
  await expect(plex.libraries({ verifyResponse: true })).rejects.toThrow("library response");
  respond(200, {});
  await expect(plex.libraries({ verifyResponse: true })).rejects.toThrow("library response");
  respond(200, { MediaContainer: { size: 0 } });
  await expect(plex.libraries({ verifyResponse: true })).resolves.toEqual([]);
  expect(request).toHaveBeenLastCalledWith("https://media.example/library/sections", expect.objectContaining({
    redirect: "manual", timeoutMs: 12000, maxResponseBytes: 524288,
    headers: expect.objectContaining({ "X-Plex-Token": "fixture-token" }),
  }));
  for (const kind of ["jellyfin", "emby"] as const) {
    const client = new MediaServerClient(http, kind, draft);
    respond(200, { unrelated: [] });
    await expect(client.libraries({ verifyResponse: true })).rejects.toThrow("library response");
    respond(200, [{ ItemId: "1", Name: "Films", CollectionType: "movies", Locations: ["/Films"] }]);
    await expect(client.libraries({ verifyResponse: true })).resolves.toEqual([
      { id: "1", name: "Films", kind: "movies", paths: ["/Films"] },
    ]);
  }
});

it("builds credential-free provider links only from exact item and current server identity", async () => {
  const request = vi.spyOn(SafeHttpClient.prototype, "request").mockResolvedValue({ json: () => ({ Id: "server-1", MediaContainer: { machineIdentifier: "machine-2" } }) } as Awaited<ReturnType<SafeHttpClient["request"]>>);
  const http = new SafeHttpClient({ allowPrivateHosts: [] });
  const jelly = new MediaServerClient(http, "jellyfin", { url: "https://media.example/jellyfin/", token: "secret" });
  expect(await jelly.itemWebLink("item-3")).toBe("https://media.example/jellyfin/web/index.html#/details?id=item-3&serverId=server-1");
  expect(await new MediaServerClient(http, "emby", { url: "https://media.example/emby", token: "secret" }).itemWebLink("42")).toBe("https://media.example/emby/web/index.html#!/item?id=42&serverId=server-1");
  const plex = new MediaServerClient(http, "plex", { url: "https://plex.example", token: "secret" });
  expect(await plex.itemWebLink("42")).toBe("https://app.plex.tv/desktop/#!/server/machine-2/details?key=%2Flibrary%2Fmetadata%2F42");
  expect(request.mock.calls.every(([url]) => !String(url).includes("secret"))).toBe(true);
  expect(await jelly.itemWebLink("../bad")).toBeNull();
});
it("rejects configured credential/query/unsafe URLs and missing or malformed machine identities", async () => {
  const request = vi.spyOn(SafeHttpClient.prototype, "request").mockResolvedValue({ json: () => ({ Id: "" }) } as Awaited<ReturnType<SafeHttpClient["request"]>>);
  const http = new SafeHttpClient({ allowPrivateHosts: [] });
  for (const url of ["https://user:secret@media.example", "https://media.example?api_key=secret", "https://media.example/#token=secret", "javascript:alert(1)"]) {
    expect(await new MediaServerClient(http, "emby", { url, token: "secret" }).itemWebLink("42")).toBeNull();
  }
  expect(request).not.toHaveBeenCalled();
  expect(await new MediaServerClient(http, "emby", { url: "https://media.example", token: "secret" }).itemWebLink("42")).toBeNull();
});
