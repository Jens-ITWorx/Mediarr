import { setApiMutationScope } from "./lib/mutation-intents.js";
import { isCanonicalPublicVideoListParams } from "./lib/library-list-search.js";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { previewRole, sessionAsPreviewed, subscribePreviewRole } from "./lib/view-as-role.js";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type MutateOptions,
  type QueryClient,
} from "@tanstack/react-query";
import type { SessionResponse, SetupStatusResponse } from "@mediarr/contracts";
import { api, ApiRequestError } from "./lib/api.js";
import { apiEtags } from "./lib/api-etag.js";
import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { consumeOneTimeResponse, consumeSensitiveRequest } from "./lib/issued-token.js";

function useSensitiveMutation<TPayload, TResult>(
  request: (payload: TPayload) => Promise<TResult>,
  onSuccess?: (result: TResult) => void
) {
  const slot = useRef<TPayload | null>(null);
  const mutation = useMutation<TResult, Error, void>({
    mutationFn: () => consumeSensitiveRequest(slot, request),
    ...(onSuccess ? { onSuccess } : {}),
  });
  return {
    ...mutation,
    submit(payload: TPayload, options?: MutateOptions<TResult, Error, void>): void {
      slot.current = payload;
      mutation.mutate(undefined, options);
    },
  };
}

export function useSession() {
  // SN095: an administrator previewing another role sees the session with that role
  const preview = useSyncExternalStore(subscribePreviewRole, previewRole, () => null);
  const select = useCallback((data: SessionResponse | null) => sessionAsPreviewed(data, preview), [preview]);
  const session = useQuery({
    select,
    queryKey: ["session"],
    queryFn: async (): Promise<SessionResponse | null> => {
      try {
        return await api<SessionResponse>("/auth/session");
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 60_000,
    retry: false,
  });
  setApiMutationScope(session.isSuccess ? session.data?.user ? JSON.stringify([session.data.user.id,session.data.user.role,session.data.features?.adult === true]) : null : undefined);
  // ST103: language and density follow the account (the real session, never a role preview)
  const raw = useQueryClient().getQueryData<SessionResponse | null>(["session"]);
  useEffect(() => {
    if (raw) void import("./lib/account-display-sync.js").then((sync) => sync.syncDisplayPrefs(raw));
  }, [raw]);
  // A refused session revalidation must not keep an earlier role/Adult scope actionable.
  return session.isError ? { ...session, data: undefined } : session;
}

/**
 * A mixed-domain read is admitted only after both identity and Adult permission are known.
 * The server names private features only to a user who holds the permission, so a session without
 * `features` is a known non-Adult session. A malformed value stays unknown.
 */
export function mixedReadScope(session: SessionResponse | null | undefined): readonly [string, boolean] | null {
  const actor = session?.user?.id;
  const features = session?.features;
  const adult = features === undefined ? false : features?.adult;
  return typeof actor === "string" && actor.length > 0 && actor.trim() === actor && typeof adult === "boolean" ? [actor, adult] : null;
}

export function isCurrentMixedReadScope(qc: QueryClient, scope: readonly [string, boolean]): boolean {
  if (qc.getQueryState(["session"])?.status !== "success") return false;
  const current = mixedReadScope(qc.getQueryData<SessionResponse | null>(["session"]));
  return current !== null && current[0] === scope[0] && current[1] === scope[1];
}

/** Only these current-actor, first-page schemas are independently server-filtered public lists.
 * Resource IDs, targets, history and pagination cursors may originate in an earlier adult scope.
 * Keep unknown and legacy shapes closed, even when an arbitrary key part happens to be false.
 */
function isCurrentPublicList(key: readonly unknown[], session: SessionResponse | null | undefined): boolean {
  const scope = mixedReadScope(session);
  if (!scope || scope[1]) return false;
  const actor = scope[0];
  switch (key[0]) {
    case "ops-attention":
      return key.length === 3 && key[1] === actor && key[2] === false;
    case "ops-undo":
    case "ops-health":
      return session?.user.role === "admin" && key.length === 3 && key[1] === actor && key[2] === false;
    case "operations-analytics":
      return session?.user.role === "admin" && key.length === 4 && typeof key[1] === "number" && [7, 30, 90, 365].includes(key[1]) && key[2] === actor && key[3] === false;
    case "wanted":
      return key.length === 7 && ["missing", "cutoff"].includes(String(key[1])) && key[2] === "" && key[3] === "" && key[4] === undefined && key[5] === actor && key[6] === false;
    case "downloads":
      return (key.length === 5 && key[1] === "active" && key[2] === null && key[3] === actor && key[4] === false) ||
        (key.length === 6 && key[1] === "history" && key[2] === "" && key[3] === null && key[4] === actor && key[5] === false) ||
        (key.length === 4 && key[1] === "home" && key[2] === actor && key[3] === false) ||
        (key.length === 5 && key[1] === "home" && key[2] === "active" && key[3] === actor && key[4] === false);
    case "download-clients":
      return key.length === 3 && key[1] === actor && key[2] === false ||
        session?.user.role === "admin" && key.length === 4 && key[1] === actor && key[2] === false && key[3] === "admin";
    case "jobs-recent":
      return key.length === 3 && key[1] === actor && key[2] === false;
    case "downloads-observed":
      return key.length === 6 && typeof key[1] === "string" && ["all", "mediarr", "donor", "unknown"].includes(key[1]) &&
        typeof key[2] === "string" && ["default", "asc", "desc"].includes(key[2]) && key[3] === 0 && key[4] === actor && key[5] === false;
    case "home":
      return key.length === 4 && typeof key[1] === "string" && ["recent-movies", "recent-series", "attention"].includes(key[1]) && key[2] === actor && key[3] === false;
    case "integrity-repair-classes":
    case "integrity-repair-plans":
    case "identity-conflicts":
    case "integrity-audio-duplicates":
    case "integrity-audio-duplicate-plans":
    case "integrity-generic-duplicate-candidates":
    case "integrity-generic-duplicate-remediations":
      return key.length === 3 && key[1] === actor && key[2] === false;
    case "integrity-repair-findings":
      return key.length === 4 && typeof key[1] === "string" && key[1].length > 0 &&
        key[2] === actor && key[3] === false;
    case "integrity-report":
      return key.length === 4 && key[1] === actor && key[2] === false && key[3] === null;
    case "integrity-duplicate-assessments":
      return key[1] === actor && key[2] === false && (
        (key.length === 4 && key[3] === "candidates") ||
        (key.length === 5 && key[3] === "list" && key[4] === null)
      );
    case "movies":
    case "series":
      return key.length === 6 && key[1] === "list" && key[2] === actor && key[3] === false &&
        ["admin", "operator", "user"].includes(session?.user.role ?? "") && key[4] === session?.user.role &&
        isCanonicalPublicVideoListParams(key[5]);
    case "video-candidate-comparison":
      return key.length === 5 && key[1] === actor && key[2] === false &&
        ["admin", "operator", "user"].includes(session?.user.role ?? "") &&
        key[3] === session?.user.role && typeof key[4] === "string" && key[4].length > 0;
    case "music-deduplication":
      return key.length === 4 && key[1] === actor &&
        ["admin", "operator", "user"].includes(session?.user.role ?? "") &&
        key[2] === session?.user.role && key[3] === false;
    default:
      return false;
  }
}

/**
 * Drop every cached query that can hold adult data (master TODO 259): the adult page's own
 * ["adult", ...] queries, any query keyed by an `adult-` ref (rename preview/operations), and the
 * Workbench unregistered-media binding-target queries. The unregistered-media list itself is reset
 * so it refetches without the adult findings instead of showing them until its next refresh.
 */
export function purgeAdultQueries(qc: QueryClient): void {
  const session = qc.getQueryData<SessionResponse | null>(["session"]);
  // MA032: remembered API bodies may hold mixed-domain lists; start from nothing
  apiEtags.clear();
  qc.removeQueries({ queryKey: ["adult"] });
  // These mixed-domain views can contain Adult paths, pair IDs and retained journal evidence.
  for (const prefix of ["integrity-duplicate-assessments", "integrity-audio-duplicates",
    "integrity-audio-duplicate-plans", "integrity-generic-duplicate-candidates",
    "integrity-generic-duplicate-remediations", "integrity-report", "identity-conflicts",
    "integrity-repair-classes", "integrity-repair-findings", "integrity-repair-dry-run",
    "integrity-repair-plan", "integrity-repair-plans", "music-deduplication", "video-candidate-comparison", "movies", "series",
    "ops-attention", "ops-undo", "ops-health", "operations-analytics", "wanted", "downloads", "download-clients", "downloads-observed", "download-observation-job", "home", "jobs-recent"]) {
    // Removing an active public query destroys its pending fetch and leaves its observer detached.
    // For the video libraries only the scoped lists are purged: ["series", id] is a Series detail
    // page (like ["movie", id]), not a library list, and removing it left the open page loading forever.
    const videoLibrary = prefix === "movies" || prefix === "series";
    qc.removeQueries({ queryKey: [prefix], predicate: query => (!videoLibrary || query.queryKey[1] === "list") && !isCurrentPublicList(query.queryKey, session) });
  }
  qc.removeQueries({
    predicate: (query) =>
      query.queryKey.some((part) => typeof part === "string" && part.startsWith("adult-")),
  });
  qc.removeQueries({
    predicate: (query) =>
      query.queryKey.length > 2 &&
      query.queryKey[0] === "workbench" &&
      query.queryKey[1] === "unregistered-media",
  });
  void qc.resetQueries({ queryKey: ["workbench", "unregistered-media"], exact: true });
}

/**
 * App-wide: whenever the session is known and lacks the adult feature (revoked permission or the
 * owner disabled the domain), purge cached adult data, whichever page is mounted.
 */
export function useAdultQueryPurge(): void {
  const session = useSession();
  const qc = useQueryClient();
  const lacksAdult = session.data !== undefined && session.data?.features?.adult !== true;
  useEffect(() => {
    if (lacksAdult) purgeAdultQueries(qc);
  }, [lacksAdult, session.data?.user?.id, session.data?.user?.role, qc]);
}

export function useSetupStatus() {
  return useQuery({
    queryKey: ["setup-status"],
    queryFn: () => api<SetupStatusResponse>("/auth/setup-status"),
    staleTime: Infinity,
    retry: 1,
  });
}

/**
 * A correct password does not necessarily produce a session: for an MFA-enrolled account the server
 * answers with a short-lived, single-use CHALLENGE that must be exchanged for a session with a second
 * factor. The two shapes are distinguished here so the UI can move to the challenge step.
 */
export type LoginOutcome =
  | { kind: "session"; session: SessionResponse }
  | {
      kind: "mfa";
      challengeToken: string;
      expiresAt: string;
      passkeyAvailable: boolean;
    };

interface LoginResponse {
  mfaRequired?: boolean;
  challengeToken?: string;
  expiresAt?: string;
  passkeyAvailable?: boolean;
}

export function useLogin() {
  const qc = useQueryClient();
  const slot = useRef<{ username: string; password: string } | null>(null);
  const reveal = useRef<((outcome: LoginOutcome) => void) | null>(null);
  const mutation = useMutation<void, Error, void>({
    mutationFn: () =>
      consumeSensitiveRequest(slot, async (body) => {
        await consumeOneTimeResponse(
          async (): Promise<LoginOutcome> => {
            const res = await api<LoginResponse>("/auth/login", {
              method: "POST",
              body: JSON.stringify(body),
            });
            if (res.mfaRequired === true && res.challengeToken) {
              return {
                kind: "mfa",
                challengeToken: res.challengeToken,
                expiresAt: res.expiresAt ?? "",
                passkeyAvailable: res.passkeyAvailable === true,
              };
            }
            return { kind: "session", session: res as unknown as SessionResponse };
          },
          (outcome) => {
            if (outcome.kind === "session") qc.setQueryData(["session"], outcome.session);
            reveal.current?.(outcome);
            reveal.current = null;
          }
        );
      }),
    onSettled: () => {
      reveal.current = null;
    },
  });
  return {
    ...mutation,
    submit(
      payload: { username: string; password: string },
      onOutcome?: (outcome: LoginOutcome) => void
    ): void {
      slot.current = payload;
      reveal.current = onOutcome ?? null;
      mutation.mutate();
    },
  };
}

/** Exchange an MFA challenge + second factor (TOTP or a recovery code) for a session. */
export function useMfaVerify() {
  const qc = useQueryClient();
  return useSensitiveMutation(
    (body: { challengeToken: string; code: string }) =>
      api<SessionResponse & { usedRecoveryCode?: boolean }>("/auth/mfa/verify", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    (session) => qc.setQueryData(["session"], session)
  );
}

/** Complete the password-first MFA challenge with a user-verifying passkey. */
export function usePasskeyVerify() {
  const qc = useQueryClient();
  return useSensitiveMutation(
    async (challengeToken: string) => {
      const ceremony = await api<{
        ceremonyId: string;
        options: PublicKeyCredentialRequestOptionsJSON;
      }>("/auth/mfa/passkey/options", {
        method: "POST",
        body: JSON.stringify({ challengeToken }),
      });
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const response = await startAuthentication({ optionsJSON: ceremony.options });
      return api<SessionResponse & { usedPasskey: true }>("/auth/mfa/passkey/verify", {
        method: "POST",
        body: JSON.stringify({ ceremonyId: ceremony.ceremonyId, response }),
      });
    },
    (session) => qc.setQueryData(["session"], session)
  );
}

/** Re-prove the current session with a passkey for sensitive account controls. */
export function usePasskeyStepUp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const ceremony = await api<{
        ceremonyId: string;
        options: PublicKeyCredentialRequestOptionsJSON;
      }>("/auth/passkeys/step-up/options", { method: "POST" });
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const response = await startAuthentication({ optionsJSON: ceremony.options });
      return api<Pick<SessionResponse, "mfaRequired" | "mfaVerifiedAt" | "stepUpExpiresAt">>(
        "/auth/passkeys/step-up/verify",
        {
          method: "POST",
          body: JSON.stringify({ ceremonyId: ceremony.ceremonyId, response }),
        }
      );
    },
    onSuccess: (assurance) => {
      qc.setQueryData<SessionResponse | null>(["session"], (current) =>
        current ? { ...current, ...assurance } : current
      );
    },
  });
}

export function useSetup() {
  const qc = useQueryClient();
  return useSensitiveMutation(
    (body: { username: string; password: string; bootstrapToken?: string }) =>
      api<SessionResponse>("/auth/setup", { method: "POST", body: JSON.stringify(body) }),
    (session) => {
      qc.setQueryData(["session"], session);
      qc.setQueryData(["setup-status"], { setupComplete: true });
    }
  );
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ ok: true }>("/auth/logout", { method: "POST" }),
    onSuccess: () => {
      // MA032: remembered API bodies belong to this session; none outlive sign-out
      apiEtags.clear();
      qc.setQueryData(["session"], null);
    },
  });
}

/**
 * Roles (TODO 322): an operator may search, acquire and control jobs, like an admin; configuration
 * and security stay admin-only. The server enforces this; the UI only mirrors it.
 */
export function canOperate(role: string | null | undefined): boolean {
  return role === "admin" || role === "operator";
}
