import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { settingsWriteClaims } from "../lib/settings-write-claims.js";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { settingsGroupFromHash } from "../lib/settings-navigation.js";
import { ApiRequestError, api, isOfflineMutation } from "../lib/api.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import {
  settingsPanelSnapshot,
  settingsPanelTransitionBlocked,
  updateSettingsPanelState,
  type SettingsPanelState,
} from "../lib/settings-panel-state.js";
interface ProtectionContext {
  confirm: (message: string) => Promise<boolean>;
  ready: boolean;
  setReady: (ready: boolean) => void;
  entries: ReadonlyMap<string, SettingsPanelState>;
  report: (id: string, value: SettingsPanelState | null) => void;
}
const Protection = createContext<ProtectionContext | null>(null);
export function SettingsPanelProtection({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false),
    [confirmation, setConfirmation] = useState<string | null>(null);
  const answer = useRef<((confirmed: boolean) => void) | null>(null);
  const confirm = useCallback(
    (message: string) =>
      new Promise<boolean>((resolve) => {
        if (answer.current !== null) {
          resolve(false);
          return;
        }
        answer.current = resolve;
        setConfirmation(message);
      }),
    []
  );
  const dismiss = (confirmed: boolean) => {
    const resolve = answer.current;
    answer.current = null;
    setConfirmation(null);
    resolve?.(confirmed);
  };
  useLayoutEffect(
    () => () => {
      answer.current?.(false);
      answer.current = null;
    },
    []
  );
  const [localEntries, setEntries] = useState<ReadonlyMap<string, SettingsPanelState>>(
    () => new Map()
  );
  const scope = useSettingsClientRead(),
    claims = settingsWriteClaims(useQueryClient());
  const unresolved = useSyncExternalStore(claims.subscribe, claims.snapshot, claims.snapshot);
  const actor = scope.allowed ? scope.scope?.[0] : undefined;
  const entries = useMemo(() => {
    const next = new Map(localEntries);
    unresolved
      .filter((entry) => entry.actor === actor)
      .forEach((entry, index) =>
        next.set(`issued:${index}`, {
          family: entry.family,
          dirty: false,
          pending: entry.pending,
          uncertain: entry.uncertain,
        })
      );
    return next;
  }, [localEntries, unresolved, actor]);
  const router = useRouter();
  const group = useRouterState({ select: (state) => settingsGroupFromHash(state.location.hash) });
  const report = useCallback((id: string, value: SettingsPanelState | null) => {
    setEntries((previous) => updateSettingsPanelState(previous, id, value));
  }, []);
  const blocked = entries.size > 0 || confirmation !== null;
  // useBlocker strips hash from its typed locations; the history boundary retains hash/back targets.
  useLayoutEffect(() => {
    if (!blocked) return;
    return router.history.block({
      blockerFn: ({ nextLocation }) =>
        settingsPanelTransitionBlocked(
          true,
          unresolved.some((entry) => entry.actor === actor) ? "acquisition" : group,
          nextLocation
        ),
      enableBeforeUnload: true,
    });
  }, [blocked, group, router, unresolved, actor]);
  const value = useMemo(
    () => ({ entries, report, ready, setReady, confirm }),
    [entries, report, ready, confirm]
  );
  return (
    <Protection.Provider value={value}>
      {children}
      {confirmation !== null && (
        <WorkspaceDialog
          open
          title={t("settings.client.delete")}
          onClose={() => dismiss(false)}
          width="lg"
        >
          <p className="text-ui">{confirmation}</p>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button onClick={() => dismiss(false)}>{t("settings.form.cancel")}</Button>
            <Button variant="danger" onClick={() => dismiss(true)}>
              {t("settings.client.delete")}
            </Button>
          </div>
        </WorkspaceDialog>
      )}
    </Protection.Provider>
  );
}
export function useSettingsPanelState(
  family: string,
  state: { dirty?: boolean; pending?: boolean; uncertain?: boolean }
) {
  const context = useContext(Protection),
    id = useId(),
    dirty = state.dirty === true,
    pending = state.pending === true,
    uncertain = state.uncertain === true;
  const report = context?.report;
  const publish = useCallback(
    (next: { dirty?: boolean; pending?: boolean; uncertain?: boolean }) =>
      report?.(id, settingsPanelSnapshot(family, next)),
    [id, family, report]
  );
  useLayoutEffect(() => {
    publish({ dirty, pending, uncertain });
  }, [dirty, pending, uncertain, publish]);
  useLayoutEffect(() => () => report?.(id, null), [id, report]);
  return publish;
}
export function useSettingsReadiness(ready: boolean) {
  const setReady = useContext(Protection)?.setReady;
  useLayoutEffect(() => {
    setReady?.(ready);
    return () => setReady?.(false);
  }, [ready, setReady]);
}
export function useSettingsFamilyBusy(family: string, includeDirty = false) {
  const context = useContext(Protection);
  return [...(context?.entries.values() ?? [])].some(
    (entry) =>
      entry.family === family && (entry.pending || entry.uncertain || (includeDirty && entry.dirty))
  );
}
export function useSettingsPanelProtected() {
  return (useContext(Protection)?.entries.size ?? 0) > 0;
}
export function useSettingsDeleteConfirmation() {
  const confirm = useContext(Protection)?.confirm;
  return (message: string) => confirm?.(message) ?? Promise.resolve(false);
}
export function SettingsPanelProtectionNotice() {
  const context = useContext(Protection);
  if (!context?.entries.size) return null;
  const unknown = [...context.entries.values()].some((entry) => entry.uncertain);
  return (
    <p role={unknown ? "alert" : "status"} className="mt-3 text-ui text-ink-2">
      {t(unknown ? "settingsPanels.uncertain" : "settingsPanels.finishFirst")}
    </p>
  );
}
function knownRefusal(error: unknown) {
  if (!(error instanceof ApiRequestError)) return false;
  if (
    ["REQUEST_OUTCOME_UNKNOWN", "REQUEST_ALREADY_COMPLETED", "IDEMPOTENCY_CONFLICT"].includes(
      String(error.apiError.details?.reason)
    )
  )
    return false;
  // Some endpoints commit configuration before enqueue can deny an effect; EFFECT_DENIED is not proof of rollback.
  if (error.apiError.code === "EFFECT_DENIED") return false;
  return (
    (error.status === 400 && error.apiError.code === "VALIDATION_FAILED") ||
    (error.status === 401 && error.apiError.code === "UNAUTHENTICATED") ||
    (error.status === 403 && error.apiError.code === "FORBIDDEN") ||
    (error.status === 404 && error.apiError.code === "NOT_FOUND") ||
    (error.status === 409 && error.apiError.code === "CONFLICT")
  );
}
/** Settings-local outcome guard. No credentials/payloads are copied into the shared protection registry. */
export function useSettingsWrite(family: string) {
  const context = useContext(Protection),
    scope = useSettingsClientRead(),
    alive = useRef(true);
  const claims = settingsWriteClaims(useQueryClient()),
    actor = scope.scope?.[0];
  const unresolved = useSyncExternalStore(claims.subscribe, claims.snapshot, claims.snapshot);
  const retained = unresolved.find((entry) => entry.actor === actor && entry.family === family);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const readReady = context ? context.ready : scope.allowed;
  const readyRef = useRef(readReady);
  readyRef.current = readReady;
  const [pending, setPending] = useState(false),
    [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false),
    unknown = useRef(false);
  const publish = useSettingsPanelState(family, { pending, uncertain });
  const request = async <T,>(
    path: string,
    init: RequestInit,
    valid: (value: unknown) => value is T
  ): Promise<T> => {
    if (unknown.current || retained?.uncertain) throw new Error(t("settingsPanels.uncertain"));
    if (inFlight.current || retained?.pending) throw new Error(t("settingsPanels.finishFirst"));
    if (!alive.current || !scope.current() || !readyRef.current)
      throw new Error(t("settingsPanels.readRequired"));
    if (isOfflineMutation(init)) return await api<T>(path, init); // known pre-issue failure, no uncertain write
    if (!actor) throw new Error(t("settingsPanels.readRequired"));
    const ticket = claims.claim(actor, family);
    if (!ticket) throw new Error(t("settingsPanels.finishFirst"));
    let known = false;
    inFlight.current = true;
    publish({ pending: true });
    setPending(true);
    try {
      const result = await api<unknown>(path, init);
      if (!valid(result)) throw new Error(t("settingsPanels.invalidAck"));
      known = true;
      return result;
    } catch (error) {
      known = knownRefusal(error);
      if (!known) {
        unknown.current = true;
        publish({ uncertain: true });
        setUncertain(true);
      }
      throw error;
    } finally {
      claims.settle(ticket, known);
      inFlight.current = false;
      publish({ uncertain: unknown.current });
      setPending(false);
    }
  };
  return {
    request,
    pending: pending || retained?.pending === true,
    uncertain: uncertain || retained?.uncertain === true,
    readReady,
  };
}
export function isSettingsOk(value: unknown): value is { ok: true } {
  return !!value && typeof value === "object" && "ok" in value && value.ok === true;
}
