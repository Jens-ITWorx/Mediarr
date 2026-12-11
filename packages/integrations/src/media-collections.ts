import { createHash } from "node:crypto";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { SafeHttpClient, SafeRequestOptions } from "@mediarr/networking";
import { MediaServerClient, type MediaServerSettings } from "./mediaservers.js";

export type CollectionDomain = "movie" | "series";
export interface NativeCollectionContext { kind: "plex" | "jellyfin"; serverId: string; accountId: string; libraryId: string; domain: CollectionDomain }
export interface NativeCollectionItem { id: string; tmdbId: string | null }
export interface NativeCollectionSnapshot { context: NativeCollectionContext; id: string; title: string; createdAt: string; itemIds: string[]; revision: string }
export type NativeCollectionCommand =
  | { action: "create"; context: NativeCollectionContext; title: string; itemIds: string[] }
  | { action: "add" | "remove"; expected: NativeCollectionSnapshot; itemIds: string[] };
export interface NativeCollectionsPort {
  context(libraryId: string, domain: CollectionDomain, signal?: AbortSignal): Promise<NativeCollectionContext>;
  catalog(context: NativeCollectionContext, signal?: AbortSignal): Promise<NativeCollectionItem[]>;
  read(context: NativeCollectionContext, id: string, signal?: AbortSignal): Promise<NativeCollectionSnapshot>;
  write(command: NativeCollectionCommand, beforeDispatch: () => Promise<void>, signal?: AbortSignal): Promise<{ id: string }>;
}
export class NativeCollectionNotSentError extends Error { constructor() { super("Collection command was refused before transport"); this.name = "NativeCollectionNotSentError"; } }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const numericId = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,15}$/.test(value);
const guid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/i.test(value.replaceAll("-", ""));
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function unavailable(): never { throw new Error("Current complete native collection evidence is unavailable"); }

/** Native collection operations only; never deletes media, edits user tags or adopts a name match.
 * Plex protocol: developer.plex.tv/pms + python-plexapi collection implementation.
 * Jellyfin protocol: Jellyfin.Api/Controllers/CollectionController.cs. */
export class MediaCollectionsClient {
  constructor(private readonly http: SafeHttpClient, private readonly kind: "plex" | "jellyfin", private readonly settings: MediaServerSettings) {}
  private url(path: string) { return `${this.settings.url.replace(/\/+$/, "")}${path}`; }
  private headers(): Record<string, string> {
    const token = this.settings.token;
    if (!token || token.length > 4096 || /[\u0000-\u001f\u007f]/.test(token)) return unavailable();
    return this.kind === "plex" ? { accept: "application/json", "X-Plex-Token": token } : { accept: "application/json", authorization: `MediaBrowser Client="Mediarr", Device="Mediarr", DeviceId="mediarr-collections", Version="0.1", Token="${token.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` };
  }
  private async readJson(path: string, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted(); const url = this.url(path);
    const response = await this.http.request(url, { headers: this.headers(), redirect: "manual", timeoutMs: 10_000, maxResponseBytes: 1024 * 1024, ...(signal ? { signal } : {}) });
    signal?.throwIfAborted(); if (response.statusCode !== 200 || response.url !== new URL(url).href) return unavailable(); return response.json();
  }
  private validId(value: unknown): value is string { return this.kind === "plex" ? numericId(value) : guid(value); }
  async context(libraryId: string, domain: CollectionDomain, signal?: AbortSignal): Promise<NativeCollectionContext> {
    if (!this.validId(libraryId)) return unavailable();
    if (this.kind === "plex") {
      const identity = await this.readJson("/identity", signal);
      if (!object(identity) || !object(identity.MediaContainer) || typeof identity.MediaContainer.machineIdentifier !== "string" || !/^[a-f0-9-]{16,64}$/i.test(identity.MediaContainer.machineIdentifier)) return unavailable();
      const native = new MediaServerClient(this.http, "plex", this.settings);
      const accountId = await native.musicAccount(signal); if (!accountId) return unavailable();
      const libraries = await this.readJson("/library/sections", signal);
      if (!object(libraries) || !object(libraries.MediaContainer) || !Array.isArray(libraries.MediaContainer.Directory) || libraries.MediaContainer.Directory.length > 128) return unavailable();
      const matches = libraries.MediaContainer.Directory.filter((row: unknown) => object(row) && row.key === libraryId && row.type === (domain === "movie" ? "movie" : "show"));
      if (matches.length !== 1) return unavailable();
      return { kind: this.kind, serverId: identity.MediaContainer.machineIdentifier, accountId, libraryId, domain };
    }
    if (!guid(this.settings.userId)) return unavailable();
    const server = await this.readJson("/System/Info", signal), user = await this.readJson("/Users/Me", signal);
    if (!object(server) || !guid(server.Id) || !object(user) || !guid(user.Id) || user.Id.replaceAll("-", "").toLowerCase() !== this.settings.userId.replaceAll("-", "").toLowerCase() || !object(user.Policy) || user.Policy.IsAdministrator !== true) return unavailable();
    const libraries = await this.readJson("/Library/VirtualFolders", signal);
    if (!Array.isArray(libraries) || libraries.length > 128 || libraries.filter((row: unknown) => object(row) && row.ItemId === libraryId && row.CollectionType === (domain === "movie" ? "movies" : "tvshows")).length !== 1) return unavailable();
    return { kind: this.kind, serverId: server.Id, accountId: user.Id, libraryId, domain };
  }
  private async page(path: string, offset: number, signal?: AbortSignal): Promise<{ rows: Record<string, unknown>[]; total: number }> {
    const body = await this.readJson(path, signal);
    if (this.kind === "plex") {
      if (!object(body) || !object(body.MediaContainer)) return unavailable();
      const container = body.MediaContainer, rows = container.Metadata ?? container.Directory ?? (container.size === 0 ? [] : null);
      if (!Array.isArray(rows) || rows.length > 100 || !rows.every(object) || !integer(container.totalSize) || !integer(container.offset) || container.offset !== offset || container.size !== rows.length || container.totalSize > 5000) return unavailable();
      return { rows, total: container.totalSize };
    }
    if (!object(body) || !Array.isArray(body.Items) || !body.Items.every(object) || body.Items.length > 100 || !integer(body.TotalRecordCount) || body.TotalRecordCount > 5000 || body.StartIndex !== offset) return unavailable();
    return { rows: body.Items, total: body.TotalRecordCount };
  }
  private async all(path: (offset: number) => string, signal?: AbortSignal) {
    const rows: Record<string, unknown>[] = []; let total: number | null = null;
    for (let offset = 0; offset <= 5000; offset += 100) {
      const page = await this.page(path(offset), offset, signal);
      if (total !== null && total !== page.total) return unavailable(); total = page.total; rows.push(...page.rows);
      if (rows.length === total) return rows;
      if (page.rows.length !== 100 || rows.length > total) return unavailable();
    }
    return unavailable();
  }
  async catalog(context: NativeCollectionContext, signal?: AbortSignal): Promise<NativeCollectionItem[]> {
    if (JSON.stringify(await this.context(context.libraryId, context.domain, signal)) !== JSON.stringify(context)) return unavailable();
    const rows = await this.all(offset => this.kind === "plex" ? `/library/sections/${context.libraryId}/all?type=${context.domain === "movie" ? 1 : 2}&includeGuids=1&X-Plex-Container-Start=${offset}&X-Plex-Container-Size=100` : `/Items?ParentId=${context.libraryId}&IncludeItemTypes=${context.domain === "movie" ? "Movie" : "Series"}&Recursive=true&Fields=ProviderIds&StartIndex=${offset}&Limit=100&EnableTotalRecordCount=true`, signal);
    const items = rows.map(row => {
      const id = this.kind === "plex" ? row.ratingKey : row.Id;
      if (!this.validId(id) || (this.kind === "plex" ? row.type !== (context.domain === "movie" ? "movie" : "show") : row.Type !== (context.domain === "movie" ? "Movie" : "Series"))) return unavailable();
      const ids = this.kind === "plex" && Array.isArray(row.Guid) ? row.Guid.filter(object).map(item => typeof item.id === "string" ? /^tmdb:\/\/([1-9]\d*)$/.exec(item.id)?.[1] : null).filter((value): value is string => !!value)
        : object(row.ProviderIds) && numericId(row.ProviderIds.Tmdb) ? [row.ProviderIds.Tmdb] : [];
      return { id, tmdbId: new Set(ids).size === 1 ? ids[0]! : null };
    });
    if (new Set(items.map(item => item.id)).size !== items.length || JSON.stringify(await this.context(context.libraryId, context.domain, signal)) !== JSON.stringify(context)) return unavailable();
    return items;
  }
  async read(context: NativeCollectionContext, id: string, signal?: AbortSignal): Promise<NativeCollectionSnapshot> {
    if (!this.validId(id) || JSON.stringify(await this.context(context.libraryId, context.domain, signal)) !== JSON.stringify(context)) return unavailable();
    const body = await this.readJson(this.kind === "plex" ? `/library/metadata/${id}` : `/Users/${context.accountId}/Items/${id}`, signal);
    let title: string, createdAt: string;
    if (this.kind === "plex") {
      if (!object(body) || !object(body.MediaContainer)) return unavailable();
      const rows = body.MediaContainer.Metadata ?? body.MediaContainer.Directory;
      if (!Array.isArray(rows) || rows.length !== 1 || !object(rows[0])) return unavailable();
      const row = rows[0];
      if (row.ratingKey !== id || row.type !== "collection" || row.smart !== false || String(row.librarySectionID) !== context.libraryId || row.subtype !== (context.domain === "movie" ? "movie" : "show") || typeof row.title !== "string" || !integer(row.addedAt)) return unavailable();
      title = row.title; createdAt = String(row.addedAt);
    } else {
      if (!object(body) || body.Id !== id || body.Type !== "BoxSet" || typeof body.Name !== "string" || typeof body.DateCreated !== "string" || !Number.isFinite(Date.parse(body.DateCreated))) return unavailable();
      title = body.Name; createdAt = body.DateCreated;
    }
    if (!title || title.length > 256 || /[\u0000-\u001f\u007f]/.test(title)) return unavailable();
    const children = await this.all(offset => this.kind === "plex" ? `/library/metadata/${id}/children?X-Plex-Container-Start=${offset}&X-Plex-Container-Size=100` : `/Users/${context.accountId}/Items?ParentId=${id}&Recursive=false&StartIndex=${offset}&Limit=100&EnableTotalRecordCount=true`, signal);
    const itemIds = children.map(row => { const child = this.kind === "plex" ? row.ratingKey : row.Id; if (!this.validId(child)) return unavailable(); return child; }).sort();
    if (new Set(itemIds).size !== itemIds.length || JSON.stringify(await this.context(context.libraryId, context.domain, signal)) !== JSON.stringify(context)) return unavailable();
    return { context, id, title, createdAt, itemIds, revision: digest([context, id, title, createdAt, itemIds]) };
  }
  async write(command: NativeCollectionCommand, beforeDispatch: () => Promise<EffectCapability>, signal?: AbortSignal): Promise<{ id: string }> {
    const context = command.action === "create" ? command.context : command.expected.context;
    let path: string, method: "POST" | "PUT" | "DELETE", id: string | null = null;
    try {
      if (!command.itemIds.length || command.itemIds.length > 100 || new Set(command.itemIds).size !== command.itemIds.length || !command.itemIds.every(value => this.validId(value))) return unavailable();
      if (JSON.stringify(await this.context(context.libraryId, context.domain, signal)) !== JSON.stringify(context)) return unavailable();
      if (command.action !== "create") {
        const actual = await this.read(context, command.expected.id, signal); if (actual.revision !== command.expected.revision) return unavailable(); id = actual.id;
      } else if (!command.title || command.title.length > 200 || /[\u0000-\u001f\u007f]/.test(command.title)) return unavailable();
      if (this.kind === "plex") {
        const uri = `server://${context.serverId}/com.plexapp.plugins.library/library/metadata/${command.itemIds.join(",")}`;
        if (command.action === "create") { path = `/library/collections?${new URLSearchParams({ type: context.domain === "movie" ? "1" : "2", title: command.title, smart: "0", sectionId: context.libraryId, uri })}`; method = "POST"; }
        else if (command.action === "add") { path = `/library/metadata/${id}/items?${new URLSearchParams({ uri })}`; method = "PUT"; }
        else { if (command.itemIds.length !== 1 || !command.expected.itemIds.includes(command.itemIds[0]!)) return unavailable(); path = `/library/metadata/${id}/items/${command.itemIds[0]}`; method = "DELETE"; }
      } else {
        if (command.action === "create") { path = `/Collections?${new URLSearchParams({ name: command.title, ids: command.itemIds.join(","), isLocked: "true" })}`; method = "POST"; }
        else { if (command.action === "remove" && !command.itemIds.every(item => command.expected.itemIds.includes(item))) return unavailable(); path = `/Collections/${id}/Items?${new URLSearchParams({ ids: command.itemIds.join(",") })}`; method = command.action === "add" ? "POST" : "DELETE"; }
      }
      signal?.throwIfAborted(); assertCapability(await beforeDispatch(), "EXTERNAL_MUTATION", "media-collections.publish"); signal?.throwIfAborted();
    } catch { throw new NativeCollectionNotSentError(); }
    const url = this.url(path), response = await this.http.request(url, { method, headers: this.headers(), redirect: "manual", timeoutMs: 15_000, maxResponseBytes: 128 * 1024, ...(signal ? { signal } : {}) } satisfies SafeRequestOptions);
    signal?.throwIfAborted(); if (response.url !== new URL(url).href || response.statusCode !== (this.kind === "jellyfin" && command.action !== "create" ? 204 : 200)) return unavailable();
    if (id) return { id };
    const body = response.json();
    if (this.kind === "jellyfin") { if (!object(body) || !guid(body.Id)) return unavailable(); return { id: body.Id }; }
    if (!object(body) || !object(body.MediaContainer)) return unavailable(); const rows = body.MediaContainer.Metadata ?? body.MediaContainer.Directory;
    if (!Array.isArray(rows) || rows.length !== 1 || !object(rows[0]) || !numericId(rows[0].ratingKey) || rows[0].type !== "collection" || rows[0].title !== (command.action === "create" ? command.title : "")) return unavailable();
    return { id: rows[0].ratingKey };
  }
}
