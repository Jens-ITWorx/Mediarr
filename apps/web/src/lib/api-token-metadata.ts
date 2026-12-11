import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { api } from "./api.js";
import { t } from "../i18n/messages.js";

/** ST100: a live token within this many days of its expiry is flagged so it can be rotated in time. */
export const TOKEN_EXPIRY_WARNING_DAYS = 7;
export type TokenLifeState = "revoked" | "expired" | "expiringSoon" | "active";
/** Fail closed: an unparseable expiry is not trusted as live. A server `expired` flag always wins. */
export function tokenLifeState(token: Pick<ApiTokenRow, "revokedAt" | "expired" | "expiresAt">, now: number = Date.now()): TokenLifeState {
  if (token.revokedAt) return "revoked";
  if (token.expired) return "expired";
  if (token.expiresAt == null) return "active";
  const at = Date.parse(token.expiresAt);
  if (!Number.isFinite(at) || at <= now) return "expired";
  return at - now <= TOKEN_EXPIRY_WARNING_DAYS * 86_400_000 ? "expiringSoon" : "active";
}

export interface ApiTokenRow {
  id: string; name: string; scopes: string[]; createdAt: string; expiresAt: string | null;
  expired: boolean; lastUsedAt: string | null; lastUsedIp?: string | null; revokedAt: string | null;
}

/**
 * FE121: the calendar feed links that still work (not revoked, not expired), newest first, so the
 * calendar page can list them and revoke one. Only the metadata: the link value itself is shown
 * once at creation and never again.
 */
export function liveCalendarFeedLinks(tokens: readonly ApiTokenRow[], now: number = Date.now()): ApiTokenRow[] {
  return tokens
    .filter((token) => token.scopes.length === 1 && token.scopes[0] === "calendar-feed")
    .filter((token) => {
      const state = tokenLifeState(token, now);
      return state === "active" || state === "expiringSoon";
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
/** Shared by the checklist and panel; a held prior-actor read cannot populate the next actor's key. */
export function useApiTokenMetadata() {
  const session = useSession(), qc = useQueryClient();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const admin = session.isSuccess && session.data?.user.role === "admin";
  return useQuery({
    queryKey: ["api-tokens", scope?.[0] ?? null, scope?.[1] ?? null, admin ? "admin" : null],
    enabled: admin && scope !== null,
    queryFn: async ({ signal }) => {
      const current = () => scope !== null && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
      signal.throwIfAborted(); if (!current()) throw new Error(t("apiTokensPanel.administratorAccessRequired"));
      const result = await api<{ tokens: ApiTokenRow[] }>("/tokens", { signal });
      signal.throwIfAborted(); if (!current()) throw new Error(t("apiTokensPanel.administratorAccessRequired"));
      return result;
    },
    retry: false,
  });
}
