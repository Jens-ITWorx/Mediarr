import type { HttpRequester } from "@mediarr/networking";
import type { ProviderGovernor } from "@mediarr/metadata";
import type { EffectCapability } from "@mediarr/effects";
import { TraktWatchlistNotSentError } from "@mediarr/integrations";
import { openTraktWatchlistSession, type TraktCredentials } from "./trakt.js";
import type { TraktWatchlistAccess } from "./traktWatchlist.js";

/** The raw authenticated session/client remains private to the governed runtime adapter. */
export function createTraktWatchlistAccess(options: {
  http: HttpRequester; credentials: TraktCredentials; governor: ProviderGovernor;
  authorize: () => Promise<EffectCapability>;
}, priority: "foreground" | "background"): TraktWatchlistAccess {
  return async signal => {
    signal?.throwIfAborted();
    const opened = await openTraktWatchlistSession(options.http, options.credentials);
    signal?.throwIfAborted(); if (!opened) return null;
    const { session, client } = opened;
    return {
      current: transaction => session.current(transaction), commit: write => session.commit(write),
      account: readSignal => options.governor.schedule("trakt-watchlist", priority, () => client.account(readSignal ?? signal), readSignal ?? signal),
      page: (kind, page, readSignal) => options.governor.schedule("trakt-watchlist", priority, () => client.page(kind, page, readSignal ?? signal), readSignal ?? signal),
      add: async (item, beforeDispatch, writeSignal) => {
        let invoked = false;
        try {
          return await options.governor.schedule("trakt-watchlist", priority, () => {
            invoked = true;
            return client.add(item, async () => { await beforeDispatch(); return options.authorize(); }, writeSignal ?? signal);
          }, writeSignal ?? signal);
        } catch (error) { if (!invoked) throw new TraktWatchlistNotSentError(); throw error; }
      },
    };
  };
}
