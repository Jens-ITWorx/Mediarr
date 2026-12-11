import type { SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";
import type { ProviderGovernor } from "@mediarr/metadata";
import type { SafeHttpClient } from "@mediarr/networking";
import { MediaCollectionsClient, NativeCollectionNotSentError, type NativeCollectionsPort } from "@mediarr/integrations";
import { openSettings } from "./secret-fields.js";

/** Private adapter; only the reviewed service receives a port, and no raw mutator escapes Runtime. */
export function createMediaCollectionsNativeFactory(db: Db, options: {
  http: SafeHttpClient; secretBox?: SecretBox; governor: ProviderGovernor; authorize: () => Promise<EffectCapability>;
}) {
  return async (integrationId: string, priority: "foreground" | "background" = "foreground"): Promise<NativeCollectionsPort> => {
    const row = await db.selectFrom("integrations").select(["kind", "enabled", sql<string | null>`case when length(settings)<=262144 then settings else null end`.as("settings")]).where("id", "=", integrationId).executeTakeFirst();
    if (!row || row.enabled !== 1 || !row.settings || row.kind !== "plex" && row.kind !== "jellyfin") throw new AppError(ErrorCode.CONFLICT, "Choose an enabled Plex or Jellyfin connection", 409);
    const settings = openSettings(row.settings, options.secretBox);
    if (typeof settings.url !== "string" || !settings.url || typeof settings.token !== "string" || !settings.token || row.kind === "jellyfin" && (typeof settings.userId !== "string" || !settings.userId)) throw new AppError(ErrorCode.CONFLICT, "Configure the exact media server and account before reviewing collections", 409);
    const client = new MediaCollectionsClient(options.http, row.kind, { url: settings.url, token: settings.token, ...(typeof settings.userId === "string" ? { userId: settings.userId } : {}) });
    const schedule = <T>(work: () => Promise<T>, signal?: AbortSignal) => options.governor.schedule("media-collections", priority, work, signal);
    return {
      context: (libraryId, domain, signal) => schedule(() => client.context(libraryId, domain, signal), signal),
      catalog: (context, signal) => schedule(() => client.catalog(context, signal), signal),
      read: (context, id, signal) => schedule(() => client.read(context, id, signal), signal),
      write: async (command, beforeDispatch, signal) => {
        let invoked = false;
        try { return await schedule(() => { invoked = true; return client.write(command, async () => { await beforeDispatch(); return options.authorize(); }, signal); }, signal); }
        catch (error) { if (!invoked) throw new NativeCollectionNotSentError(); throw error; }
      },
    };
  };
}
