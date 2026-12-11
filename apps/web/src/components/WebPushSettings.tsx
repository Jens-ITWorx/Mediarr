import { QueryErrorState } from "./ui/index.js";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button, Panel, StateChip, Toggle } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";

/**
 * Web Push (master TODO 330): each browser/device subscribes explicitly and can unsubscribe. Off by
 * default; an administrator switches it on for the whole instance. Notifications are encrypted end
 * to end, and the server only pushes what the device's user could see in Mediarr.
 */

export interface WebPushStatus {
  enabled: boolean;
  publicKey: string | null;
  canSubscribe: boolean;
  contact?: string;
  keysSealed?: boolean;
}

export interface WebPushDevice {
  id: string;
  label: string | null;
  pushService: string;
  createdAt: string;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
}

/** What this browser can do, independent of the server. */
export type PushSupport = "insecure" | "unsupported" | "denied" | "default" | "granted";

export interface PushEnvironment {
  isSecureContext: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  permission: NotificationPermission | null;
}

/** Insecure first: outside HTTPS/localhost browsers hide the APIs, which is not "unsupported". */
export function pushSupport(env: PushEnvironment): PushSupport {
  if (!env.isSecureContext) return "insecure";
  if (!env.hasServiceWorker || !env.hasPushManager || !env.hasNotification) return "unsupported";
  if (env.permission === "denied") return "denied";
  return env.permission === "granted" ? "granted" : "default";
}

export function currentPushEnvironment(): PushEnvironment {
  if (typeof window === "undefined" || typeof navigator === "undefined")
    return { isSecureContext: true, hasServiceWorker: false, hasPushManager: false, hasNotification: false, permission: null };
  const hasNotification = "Notification" in window;
  return {
    isSecureContext: window.isSecureContext,
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
    hasNotification,
    permission: hasNotification ? Notification.permission : null,
  };
}

/** applicationServerKey from the server's base64url public key. */
export function applicationServerKey(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64url.length / 4) * 4, "=");
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** A short, non-identifying device label ("Firefox on Linux"). */
export function deviceLabel(userAgent: string): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "Browser";
  const os = /Android/.test(userAgent)
    ? "Android"
    : /iPhone|iPad/.test(userAgent)
      ? "iOS"
      : /Windows/.test(userAgent)
        ? "Windows"
        : /Mac OS X/.test(userAgent)
          ? "macOS"
          : /Linux/.test(userAgent)
            ? "Linux"
            : "unknown OS";
  return `${browser} on ${os}`;
}

const LOCAL_KEY = "mediarr.webpush.subscriptionId";
const readLocal = (): string | null => {
  try {
    return window.localStorage.getItem(LOCAL_KEY);
  } catch {
    return null;
  }
};
const writeLocal = (value: string | null): void => {
  try {
    if (value) window.localStorage.setItem(LOCAL_KEY, value);
    else window.localStorage.removeItem(LOCAL_KEY);
  } catch {
    /* per-device convenience only */
  }
};

async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

const SUPPORT_TEXT: Record<Exclude<PushSupport, "default" | "granted">, { title: string; body: string }> = {
  insecure: {
    get title() { return t("webPushSettings.needsHttps"); },
    get body() { return t("webPushSettings.browsersOnlyOfferPushNotifications"); },
  },
  unsupported: {
    get title() { return t("webPushSettings.notSupportedInThisBrowser"); },
    get body() { return t("webPushSettings.thisBrowserDoesNotSupport"); },
  },
  denied: {
    get title() { return t("webPushSettings.blockedInTheBrowser"); },
    get body() { return t("webPushSettings.notificationsAreBlockedForThis"); },
  },
};

export function WebPushSettings({
  effectsDisabled,
  disabledReason,
  environment,
}: {
  effectsDisabled: boolean;
  disabledReason: string;
  /** test seam; defaults to the real browser */
  environment?: PushEnvironment;
}) {
  const session = useSession();
  const qc = useQueryClient();
  const isAdmin = session.data?.user.role === "admin";
  const [env, setEnv] = useState<PushEnvironment>(() => environment ?? currentPushEnvironment());
  const [localId, setLocalId] = useState<string | null>(() => (typeof window === "undefined" ? null : readLocal()));
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const support = pushSupport(env);

  const status = useQuery({
    queryKey: ["webpush"],
    queryFn: () => api<WebPushStatus>("/notifications/webpush"),
  });
  const devices = useQuery({
    queryKey: ["webpush", "subscriptions"],
    queryFn: () => api<{ subscriptions: WebPushDevice[] }>("/notifications/webpush/subscriptions"),
  });

  // The browser may have dropped the subscription (cleared site data, expired): forget the local id.
  useEffect(() => {
    if (environment || support === "insecure" || support === "unsupported") return;
    void navigator.serviceWorker
      .getRegistration()
      .then((reg) => reg?.pushManager.getSubscription())
      .then((sub) => {
        if (!sub) {
          writeLocal(null);
          setLocalId(null);
        }
      })
      .catch(() => undefined);
  }, [environment, support]);

  const refresh = () => void qc.invalidateQueries({ queryKey: ["webpush"] });

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api<WebPushStatus>("/notifications/webpush", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: refresh,
  });

  const enable = useMutation({
    mutationFn: async () => {
      const publicKey = status.data?.publicKey;
      if (!publicKey) throw new Error(t("webPushSettings.webPushIsTurnedOff"));
      const permission = await Notification.requestPermission();
      setEnv(currentPushEnvironment());
      if (permission !== "granted") throw new Error(permission === "denied" ? t("webPushSettings.notificationsWereBlockedInThe") : t("webPushSettings.notificationPermissionWasNotGranted"));
      const reg = await registration();
      const existing = await reg.pushManager.getSubscription();
      const sub = existing ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(publicKey) }));
      const created = await api<{ id: string }>("/notifications/webpush/subscriptions", {
        method: "POST",
        body: JSON.stringify({ subscription: sub.toJSON(), label: deviceLabel(navigator.userAgent) }),
      });
      writeLocal(created.id);
      setLocalId(created.id);
    },
    onSuccess: () => {
      setMessage({ tone: "success", text: t("webPushSettings.pushNotificationsAreOnFor") });
      refresh();
    },
    onError: (error) => setMessage({ tone: "danger", text: error instanceof Error ? error.message : t("webPushSettings.couldNotEnablePushNotifications") }),
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      if (id === localId && support !== "insecure" && support !== "unsupported") {
        const reg = await navigator.serviceWorker.getRegistration();
        await (await reg?.pushManager.getSubscription())?.unsubscribe();
      }
      await api(`/notifications/webpush/subscriptions/${id}`, { method: "DELETE" });
      if (id === localId) {
        writeLocal(null);
        setLocalId(null);
      }
    },
    onSuccess: () => {
      setMessage({ tone: "success", text: t("webPushSettings.deviceRemovedItWillNot") });
      refresh();
    },
    onError: (error) => setMessage({ tone: "danger", text: error instanceof Error ? error.message : t("webPushSettings.couldNotRemoveTheDevice") }),
  });

  const test = useMutation({
    mutationFn: () => api<{ attempted: number; sent: number; failed: number; removed: number }>("/notifications/webpush/test", { method: "POST" }),
    onSuccess: (result) => {
      setMessage(
        result.attempted === 0
          ? { tone: "danger", text: t("webPushSettings.noDeviceIsSubscribedYet") }
          : result.sent > 0
            ? { tone: "success", text: t("residual.test_sent_to_value0_device_s_value1_value2_fa2976", { value0: result.sent, value1: result.failed ? t("residual.value0_failed_c9e8cf", { value0: result.failed }) : "", value2: result.removed ? t("residual.value0_expired_and_removed_557464", { value0: result.removed }) : "" }) }
            : { tone: "danger", text: t("webPushSettings.thePushServiceDidNot", { failed: result.failed, removed: result.removed }) }
      );
      refresh();
    },
    onError: (error) => setMessage({ tone: "danger", text: error instanceof Error ? error.message : t("webPushSettings.theTestPushCouldNot") }),
  });

  const enabled = status.data?.enabled === true;
  const list = devices.data?.subscriptions ?? [];
  const thisDevice = localId !== null && list.some((d) => d.id === localId);
  const busy = enable.isPending || remove.isPending || test.isPending || toggle.isPending;
  const blocked = support !== "default" && support !== "granted" ? SUPPORT_TEXT[support] : null;

  return (
    <Panel
      id="web-push"
      title={t("webPushSettings.pushNotificationsOnThisDevice")}
      description={t("webPushSettings.getMediarrNotificationsAsSystem")}
    >
      <div className="space-y-4 text-ui">
        {isAdmin && (
          <div className="space-y-1">
            <Toggle
              id="webpush-enabled"
              label={t("webPushSettings.allowWebPushForThis")}
              checked={enabled}
              onChange={(next) => toggle.mutate(next)}
              disabled={effectsDisabled || status.isPending || toggle.isPending}
            />
            <p className="text-ink-3">{t("webPushSettings.offByDefaultTurningIt")}</p>
          </div>
        )}

        {toggle.isError && <p role="alert" className="mt-2 text-ui text-danger">{toggle.error.message || t("settings.error.request")}</p>}
        {status.isError && <QueryErrorState error={status.error} onRetry={() => void status.refetch()} />}

        {!status.isPending && !enabled && (
          <p data-state="server-off" className="text-ink-3">
            {isAdmin ? t("webPushSettings.webPushIsTurnedOff2") : t("webPushSettings.webPushIsTurnedOff3")}
          </p>
        )}

        {blocked && (
          <div data-state={support} className="border-l-4 border-warning bg-warning/10 px-3 py-2">
            <p className="font-semibold">{blocked.title}</p>
            <p>{blocked.body}</p>
          </div>
        )}

        {enabled && !blocked && (
          <div className="flex flex-wrap items-center gap-2">
            <span data-state={thisDevice ? "subscribed" : "not-subscribed"}>
              <StateChip tone={thisDevice ? "success" : "wanted"}>{thisDevice ? t("webPushSettings.thisDeviceIsSubscribed") : t("webPushSettings.notSubscribed")}</StateChip>
            </span>
            {status.data?.canSubscribe === false ? (
              <span className="text-ink-3">{t("webPushSettings.onlyUsersWhoCanSee")}</span>
            ) : thisDevice ? (
              <Button onClick={() => remove.mutate(localId!)} disabled={busy || effectsDisabled} title={effectsDisabled ? disabledReason : undefined}>{t("webPushSettings.disableOnThisDevice")}</Button>
            ) : (
              <Button variant="primary" onClick={() => enable.mutate()} disabled={busy || effectsDisabled} title={effectsDisabled ? disabledReason : undefined}>
                {enable.isPending ? t("webPushSettings.enabling") : t("webPushSettings.enableOnThisDevice")}
              </Button>
            )}
            {status.data?.canSubscribe !== false && (
              <Button onClick={() => test.mutate()} disabled={busy || effectsDisabled || list.length === 0} title={effectsDisabled ? disabledReason : list.length === 0 ? t("webPushSettings.subscribeADeviceFirst") : undefined}>{t("webPushSettings.sendTest")}</Button>
            )}
          </div>
        )}

        {enabled && !blocked && (
          // VI075: what a notification looks like on a phone, before the first real one arrives
          <figure className="max-w-sm">
            <figcaption className="mb-1 text-meta text-ink-3">{t("webPushSettings.previewCaption")}</figcaption>
            <div aria-hidden="true" className="flex items-start gap-3 rounded-sheet border border-rule bg-raised px-3 py-2.5 shadow-e2">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-accent text-on-accent">
                <UiIcon name="movie" className="text-ui" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2 text-meta text-ink-3">
                  <span>{t("webPushSettings.previewApp")}</span>
                  <span>{t("webPushSettings.previewNow")}</span>
                </span>
                <span className="block truncate text-ui font-medium text-ink">{t("webPushSettings.previewTitle")}</span>
                <span className="block truncate text-meta text-ink-2">{t("webPushSettings.previewBody")}</span>
              </span>
            </div>
          </figure>
        )}

        {message && (
          <p role={message.tone === "danger" ? "alert" : "status"} className={message.tone === "danger" ? "text-danger" : "text-success"}>
            {message.text}
          </p>
        )}

        {list.length > 0 && (
          <div>
            <p className="mb-1 font-semibold">{t("webPushSettings.yourSubscribedDevices")}</p>
            <ul className="divide-y divide-rule border border-rule">
              {list.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div>
                    <p>
                      {d.label ?? t("webPushSettings.unnamedDevice")}
                      {d.id === localId ? <span className="ml-2 text-ink-3">{t("webPushSettings.thisDevice")}</span> : null}
                    </p>
                    <p className="text-meta text-ink-3">{t("webPushSettings.viaAdded", { pushService: d.pushService, formatDateTime: formatDateTime(d.createdAt), value: d.lastSuccessAt ? t("residual.last_delivered_value0_0ffa51", { value0: formatDateTime(d.lastSuccessAt) }) : "" })}
                    </p>
                    {d.lastError && <p className="text-meta text-danger">{t("webPushSettings.lastError", { lastError: d.lastError })}</p>}
                  </div>
                  <Button variant="danger" onClick={() => remove.mutate(d.id)} disabled={busy || effectsDisabled} title={effectsDisabled ? disabledReason : undefined}>{t("webPushSettings.remove")}</Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Panel>
  );
}
