import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import type { SecretBox } from "@mediarr/config";
import type { SafeHttpClient } from "@mediarr/networking";
import type { ProviderGovernor } from "@mediarr/metadata";
import type { EffectCapability } from "@mediarr/effects";
import { MediaServerClient, NavidromePlayCountClient, MusicPlaylistNotSentError, type MusicPlaylistNative } from "@mediarr/integrations";
import { openSettings } from "./secret-fields.js";

/** Private adapter for the source-bound service; routes never receive raw native mutation access. */
export function createMusicPlaylistNativeFactory(db: Db, ports: {
  http: SafeHttpClient; secretBox?: SecretBox; governor: ProviderGovernor;
  authorize: () => Promise<EffectCapability>;
}) {
  return async (integrationId: string, priority: "foreground" | "background" = "foreground"): Promise<MusicPlaylistNative> => {
    const row = await db.selectFrom("integrations").select(["kind", "enabled", sql<string | null>`case when length(settings)<=262144 then settings else null end`.as("settings")]).where("id", "=", integrationId).executeTakeFirst();
    if (!row || row.enabled !== 1 || !row.settings || !["plex", "navidrome"].includes(row.kind)) throw new AppError(ErrorCode.CONFLICT, "Choose an enabled music playlist connection", 409);
    const settings = openSettings(row.settings, ports.secretBox);
    if (typeof settings.url !== "string" || !settings.url || typeof settings.userId !== "string" || !settings.userId) throw new AppError(ErrorCode.CONFLICT, "Save the exact music server account before reviewing playlists", 409);
    let client: MediaServerClient | NavidromePlayCountClient;
    if (row.kind === "plex") {
      if (typeof settings.token !== "string" || !settings.token) throw new AppError(ErrorCode.CONFLICT, "Save the Plex connection token before reviewing playlists", 409);
      client = new MediaServerClient(ports.http, "plex", { url: settings.url, userId: settings.userId, token: settings.token });
    } else {
      if (settings.authMode !== undefined && settings.authMode !== "apiKey" && settings.authMode !== "password") throw new AppError(ErrorCode.CONFLICT, "Review the selected Navidrome authentication mode", 409);
      if (typeof settings.clientName !== "string" || !settings.clientName || typeof settings.playerId !== "string" || !settings.playerId) throw new AppError(ErrorCode.CONFLICT, "Configure the existing Navidrome player before reviewing playlists", 409);
      if (settings.authMode === "password" ? typeof settings.password !== "string" || !settings.password : typeof settings.apiKey !== "string" || !settings.apiKey) throw new AppError(ErrorCode.CONFLICT, "Save credentials for the selected Navidrome mode", 409);
      client = new NavidromePlayCountClient(ports.http, { url: settings.url, userId: settings.userId, clientName: settings.clientName, playerId: settings.playerId, authMode: settings.authMode ?? "apiKey", apiKey: typeof settings.apiKey === "string" ? settings.apiKey : "", ...(typeof settings.password === "string" ? { password: settings.password } : {}) });
    }
    return {
      context: signal => ports.governor.schedule("music-playlists", priority, () => client.musicPlaylistContext(signal), signal),
      read: (id, signal, allowUnmarkedEmpty) => ports.governor.schedule("music-playlists", priority, () => client instanceof NavidromePlayCountClient ? client.readMusicPlaylist(id, signal, allowUnmarkedEmpty) : client.readMusicPlaylist(id, signal), signal),
      write: async (command, beforeDispatch, signal) => {
        let invoked = false;
        try {
          return await ports.governor.schedule("music-playlists", priority, () => {
            invoked = true;
            return client.writeMusicPlaylist(command, async () => { await beforeDispatch(); return ports.authorize(); }, signal);
          }, signal);
        } catch (error) {
          if (!invoked) throw new MusicPlaylistNotSentError();
          throw error;
        }
      },
    };
  };
}
