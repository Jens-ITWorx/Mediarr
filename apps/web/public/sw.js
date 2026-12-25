/*
 * Mediarr service worker (master TODO 330). It makes the app shell start offline. Opt-in periodic overview READs are handled separately below:
 *  - /api/ and /compat/ requests are NEVER intercepted: they go straight to the network, so an
 *    offline mutation can never be queued or silently replayed later;
 *  - only GET requests for the shell and same-origin built assets are cached;
 *  - navigations are network-first and fall back to the cached shell when offline.
 * It also shows Web Push notifications: only the title/body/tag the server sent (the server already
 * withholds anything outside the recipient's privacy scope), and a click opens a same-origin URL.
 */
const VERSION = "mediarr-shell-v3";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icon.svg", "/boot.css", "/boot.js"];

const NOT_SHELL = ["/feeds/", "/metrics", "/docs", "/webhooks/", "/release-push"];

/**
 * Store the new shell. When it differs from the cached one (a new build), drop the cached hashed
 * assets it does not reference: other chunks are cached again as they load, so builds never pile up.
 */
function refreshShell(cache, response, html) {
  return cache
    .match("/index.html")
    .then((previous) => (previous ? previous.text() : null))
    .then((previousHtml) =>
      cache.put("/index.html", response).then(() => {
        if (previousHtml === null || previousHtml === html) return undefined;
        // keep what the new shell references (it may already be cached by this very page load)
        const keep = new Set(html.match(/\/assets\/[^"'\s)]+/g) || []);
        return cache.keys().then((keys) =>
          Promise.all(
            keys
              .filter((key) => {
                const path = new URL(key.url).pathname;
                return path.startsWith("/assets/") && !keep.has(path);
              })
              .map((key) => cache.delete(key))
          )
        );
      })
    );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return; // never touch a mutation
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/compat/")) return;

  if (request.mode === "navigate") {
    // server-rendered surfaces (feeds with tokens, metrics, docs, webhooks) are never shell pages
    if (NOT_SHELL.some((prefix) => url.pathname.startsWith(prefix))) return;
    event.respondWith(
      fetch(request)
        .then((response) => {
          const type = response.headers.get("content-type") || "";
          if (response.ok && type.includes("text/html")) {
            const copy = response.clone();
            response
              .clone()
              .text()
              .then((html) =>
                caches.open(VERSION).then((cache) => refreshShell(cache, copy, html))
              );
          }
          return response;
        })
        .catch(() => caches.match("/index.html").then((cached) => cached || Response.error()))
    );
    return;
  }

  // the boot screen's own files: fresh when online, the installed copy when offline
  if (url.pathname === "/boot.css" || url.pathname === "/boot.js") {
    event.respondWith(
      fetch(request).catch(() =>
        caches.match(url.pathname).then((cached) => cached || Response.error())
      )
    );
    return;
  }

  // content-hashed build assets never change: cache first
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            // A stale tab can ask for a chunk the new build no longer has; an HTML answer under an
            // asset URL (an SPA fallback or proxy error page) must never be cached as that asset.
            const type = response.headers.get("content-type") || "";
            if (response.ok && !type.includes("text/html")) {
              const copy = response.clone();
              caches.open(VERSION).then((cache) => cache.put(request, copy));
            }
            return response;
          })
      )
    );
  }
});

/** Parse the decrypted push payload; anything unexpected becomes a generic notification. */
function pushPayload(event) {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {
    data = {};
  }
  const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
  // SN086: at most two known buttons, each only opening a same-origin page
  const actions = Array.isArray(data.actions)
    ? data.actions
        .filter(
          (action) => action && ACTION_IDS.includes(action.id) && typeof action.url === "string"
        )
        .slice(0, 2)
        .map((action) => ({ id: action.id, url: action.url.slice(0, 512) }))
    : [];
  // VI085: only Mediarr's own poster route; anything else is dropped
  const image = /^\/api\/v1\/artwork\/poster\/[0-9a-f-]{36}$/i.test(text(data.image, 128))
    ? data.image
    : undefined;
  return {
    title: text(data.title, 200) || "Mediarr",
    body: text(data.body, 1000),
    tag: text(data.tag, 64) || undefined,
    url: text(data.url, 2048) || "/",
    actions,
    image,
  };
}

const ACTION_IDS = ["open", "search", "retry"];

/** Button labels follow the device language (the worker has no access to the app's catalog). */
function actionLabel(id) {
  const dutch = /^nl\b/i.test((self.navigator && self.navigator.language) || "");
  if (id === "search") return dutch ? "Opnieuw zoeken" : "Search again";
  if (id === "retry") return dutch ? "Opnieuw proberen" : "Retry";
  return dutch ? "Openen" : "Open";
}

/** Resolve a payload URL against this origin; anything cross-origin falls back to the app root. */
function sameOriginUrl(raw) {
  try {
    const url = new URL(raw, self.location.origin);
    return url.origin === self.location.origin ? url.href : self.location.origin + "/";
  } catch (_) {
    return self.location.origin + "/";
  }
}

/**
 * MA113: while a Mediarr window is open in front of you, the app itself already shows what changed
 * (live updates, toasts), so the system notification would only repeat it. A browser always allows
 * a push without a notification while one of the origin's pages is visible and focused.
 */
function appInFront() {
  return self.clients
    .matchAll({ type: "window" })
    .then((windows) =>
      windows.some((client) => client.focused === true && client.visibilityState === "visible")
    )
    .catch(() => false);
}

/**
 * MA004: the installed icon shows a dot while a notification arrived that you have not looked at;
 * the app clears it as soon as it is in front (lib/app-badge.ts). Unsupported browsers ignore it.
 */
function markAppBadge() {
  const nav = self.navigator;
  if (!nav || typeof nav.setAppBadge !== "function") return Promise.resolve();
  return Promise.resolve()
    .then(() => nav.setAppBadge())
    .catch(() => undefined);
}

/** The options for one notification; buttons and a poster only when the payload carries them. */
function notificationOptions(payload) {
  const options = {
    body: payload.body,
    tag: payload.tag,
    icon: "/icon.svg",
    badge: "/icon.svg",
    data: { url: sameOriginUrl(payload.url) },
  };
  if (payload.actions.length) {
    options.actions = payload.actions.map((action) => ({
      action: action.id,
      title: actionLabel(action.id),
    }));
    options.data.actions = Object.fromEntries(
      payload.actions.map((action) => [action.id, sameOriginUrl(action.url)])
    );
  }
  if (payload.image) options.image = sameOriginUrl(payload.image);
  return options;
}

self.addEventListener("push", (event) => {
  const payload = pushPayload(event);
  event.waitUntil(
    appInFront().then((inFront) =>
      inFront
        ? undefined
        : Promise.all([
            self.registration.showNotification(payload.title, notificationOptions(payload)),
            markAppBadge(),
          ])
    )
  );
});

/**
 * Open a same-origin URL from a notification click. Only a window this worker controls can be
 * navigated (WindowClient.navigate rejects for an uncontrolled one), so prefer a controlled Mediarr
 * window; when there is none, or focusing/navigating it fails, open a new window instead.
 */
function openFromNotification(target) {
  const openWindow = () => self.clients.openWindow(target);
  return self.clients.matchAll({ type: "window" }).then((controlled) => {
    const open = controlled.find((client) => {
      try {
        return new URL(client.url).origin === self.location.origin;
      } catch (_) {
        return false;
      }
    });
    if (!open || typeof open.navigate !== "function") return openWindow();
    return Promise.resolve()
      .then(() => open.focus())
      .then((focused) => {
        const client = focused && typeof focused.navigate === "function" ? focused : open;
        return client.navigate(target);
      })
      .catch(openWindow);
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  // SN086: a button opens its own page (the app asks before anything changes); the body opens `url`
  const byAction =
    event.action && data.actions && typeof data.actions[event.action] === "string"
      ? data.actions[event.action]
      : null;
  const target = sameOriginUrl(byAction || data.url || "/");
  event.waitUntil(openFromNotification(target));
});

/* MA011: explicit opt-in periodic READs. API requests are still never intercepted or replayed.
 * Only a same-account/role, non-Adult, before-and-after session witness may commit a small
 * display-only overview. No cookie, token, username, native job ID, file path or raw error is stored.
 */
const OVERVIEW_TAG = "mediarr-public-overviews-v1";
const OVERVIEW_CONFIG = "periodic-overview-config-v1";
const OVERVIEW_PREFIX = "periodic-overview-v1/";
const OVERVIEW_MAX_BYTES = 1048576;
let overviewRunning = false;
function overviewObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function overviewScope(value) {
  if (
    !overviewObject(value) ||
    !overviewObject(value.user) ||
    typeof value.user.id !== "string" ||
    !value.user.id ||
    value.user.id.length > 200 ||
    value.user.id.trim() !== value.user.id ||
    !["admin", "operator", "user"].includes(value.user.role) ||
    typeof value.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    Date.parse(value.expiresAt) <= Date.now()
  )
    return null;
  if (
    (value.features !== undefined &&
      (!overviewObject(value.features) || value.features.adult !== false)) ||
    typeof value.mfaRequired !== "boolean" ||
    typeof value.mfaEnrollmentRequired !== "boolean" ||
    value.mfaEnrollmentRequired ||
    (value.mfaRequired &&
      (typeof value.mfaVerifiedAt !== "string" ||
        !Number.isFinite(Date.parse(value.mfaVerifiedAt))))
  )
    return null;
  return { userId: value.user.id, role: value.user.role, adult: false };
}
function overviewSame(a, b) {
  return (
    !!a &&
    !!b &&
    a.userId === b.userId &&
    a.role === b.role &&
    a.adult === false &&
    b.adult === false
  );
}
function overviewKey(scope) {
  return OVERVIEW_PREFIX + encodeURIComponent(scope.userId) + "/" + scope.role;
}
function overviewDay(now = Date.now()) {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function overviewWeekEnd(day) {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + 7)).toISOString().slice(0, 10);
}
function overviewConfig(value) {
  if (
    !overviewObject(value) ||
    value.version !== 1 ||
    value.enabled !== true ||
    typeof value.nonce !== "string" ||
    !/^[a-f0-9-]{36}$/i.test(value.nonce) ||
    !overviewObject(value.scope) ||
    typeof value.scope.userId !== "string" ||
    !value.scope.userId ||
    value.scope.userId.length > 200 ||
    !["admin", "operator", "user"].includes(value.scope.role) ||
    value.scope.adult !== false ||
    Object.keys(value).some(
      (key) => !["version", "enabled", "scope", "nonce", "lastAttempt"].includes(key)
    )
  )
    return null;
  return {
    version: 1,
    enabled: true,
    nonce: value.nonce,
    scope: { userId: value.scope.userId, role: value.scope.role, adult: false },
  };
}
function overviewStore(mode, run) {
  return new Promise((resolve) => {
    let db = null,
      settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (db) db.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 2000);
    try {
      const open = indexedDB.open("mediarr-cache", 1);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains("snapshots"))
          open.result.createObjectStore("snapshots");
      };
      open.onerror = () => finish(null);
      open.onblocked = () => finish(null);
      open.onsuccess = () => {
        db = open.result;
        if (settled) {
          db.close();
          return;
        }
        const tx = db.transaction("snapshots", mode);
        let value = null;
        tx.oncomplete = () => finish(value);
        tx.onerror = () => finish(null);
        tx.onabort = () => finish(null);
        try {
          run(tx.objectStore("snapshots"), (next) => {
            value = next;
          });
        } catch {
          tx.abort();
        }
      };
    } catch {
      finish(null);
    }
  });
}
function overviewLoadConfig() {
  return overviewStore("readonly", (store, done) => {
    const request = store.get(OVERVIEW_CONFIG);
    request.onsuccess = () => done(overviewConfig(request.result));
  });
}
function overviewCommit(config, snapshot, reason = null) {
  return overviewStore("readwrite", (store, done) => {
    const get = store.get(OVERVIEW_CONFIG);
    get.onsuccess = () => {
      const current = overviewConfig(get.result);
      if (
        !current ||
        current.nonce !== config.nonce ||
        !overviewSame(current.scope, config.scope)
      ) {
        done(false);
        return;
      }
      if (snapshot) store.put(snapshot, overviewKey(config.scope));
      store.put(
        {
          ...current,
          lastAttempt: { at: Date.now(), state: snapshot ? "updated" : "failed", reason },
        },
        OVERVIEW_CONFIG
      );
      done(true);
    };
  });
}
function overviewForget(config) {
  return overviewStore("readwrite", (store, done) => {
    const get = store.get(OVERVIEW_CONFIG);
    get.onsuccess = () => {
      const current = overviewConfig(get.result);
      if (current && current.nonce === config.nonce && overviewSame(current.scope, config.scope)) {
        store.delete(OVERVIEW_CONFIG);
        store.delete(overviewKey(config.scope));
      }
      done(true);
    };
  });
}
function overviewError(reason) {
  const error = new Error("Background overview unavailable");
  error.overviewReason = reason;
  return error;
}
async function overviewRead(path, signal, maxBytes = 524288) {
  const response = await fetch(self.location.origin + "/api/v1" + path, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers: { accept: "application/json" },
    signal,
  });
  if (response.status === 401 || response.status === 403) throw overviewError("scope");
  if (!response.ok || !(response.headers.get("content-type") || "").includes("application/json"))
    throw overviewError("network");
  const reader = response.body?.getReader();
  let text = "",
    bytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  if (reader) {
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw overviewError("budget");
        }
        text += decoder.decode(part.value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  } else {
    text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw overviewError("budget");
  }
  signal.throwIfAborted();
  try {
    return JSON.parse(text);
  } catch {
    throw overviewError("invalid-payload");
  }
}
function overviewText(value, max = 1024) {
  if (typeof value !== "string" || value.length > max) throw overviewError("invalid-payload");
  return value;
}
function overviewCount(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw overviewError("invalid-payload");
  return value;
}
function overviewDate(value) {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !/^\d{4}-\d{2}-\d{2}T/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw overviewError("invalid-payload");
  return value;
}
function overviewPoster(value) {
  return typeof value === "string" &&
    /^\/api\/v1\/artwork\/poster\/[a-f0-9-]{36}(?:\?v=[a-f0-9]{64})?$/i.test(value)
    ? value
    : undefined;
}
function overviewCalendar(value, day) {
  const domains = ["movie", "episode", "comic", "podcast", "audiobook", "book"],
    statuses = ["downloaded", "missing", "unaired", "unmonitored"];
  if (
    !overviewObject(value) ||
    !overviewObject(value.range) ||
    value.range.start !== day ||
    value.range.end !== overviewWeekEnd(day) ||
    !Array.isArray(value.entries) ||
    value.entries.length > 1000 ||
    typeof value.bookAnnouncementsIncomplete !== "boolean" ||
    !overviewObject(value.counts) ||
    !overviewObject(value.counts.byDomain) ||
    !overviewObject(value.counts.byStatus)
  )
    throw overviewError("invalid-payload");
  const entries = value.entries.map((entry) => {
    if (
      !overviewObject(entry) ||
      !domains.includes(entry.domain) ||
      !statuses.includes(entry.status) ||
      typeof entry.date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.date) ||
      entry.date < day ||
      entry.date > value.range.end ||
      typeof entry.monitored !== "boolean" ||
      typeof entry.hasFile !== "boolean"
    )
      throw overviewError("invalid-payload");
    const poster = overviewPoster(entry.posterUrl);
    return {
      id: overviewText(entry.id, 200),
      domain: entry.domain,
      date: entry.date,
      at: entry.at === null ? null : overviewDate(entry.at),
      releaseType: overviewText(entry.releaseType, 80),
      title: overviewText(entry.title),
      detail: null,
      parentId: entry.parentId === null ? null : overviewText(entry.parentId, 200),
      route:
        typeof entry.route === "string" &&
        /^\/(?:movies|series|comics|podcasts|audiobooks|books|periodicals|creators|games|music)(?:\/[A-Za-z0-9_/-]+)?$/.test(
          entry.route
        )
          ? entry.route
          : null,
      status: entry.status,
      monitored: entry.monitored,
      hasFile: entry.hasFile,
      ...(["premiere", "finale"].includes(entry.milestone) ? { milestone: entry.milestone } : {}),
      ...(poster ? { posterUrl: poster } : {}),
    };
  });
  const byDomain = Object.fromEntries(
      domains.map((key) => [key, overviewCount(value.counts.byDomain[key])])
    ),
    byStatus = Object.fromEntries(
      statuses.map((key) => [key, overviewCount(value.counts.byStatus[key])])
    ),
    total = overviewCount(value.counts.total);
  if (
    total !== entries.length ||
    Object.values(byDomain).reduce((sum, n) => sum + n, 0) !== total ||
    Object.values(byStatus).reduce((sum, n) => sum + n, 0) !== total
  )
    throw overviewError("invalid-payload");
  return {
    bookAnnouncementsIncomplete: value.bookAnnouncementsIncomplete,
    range: { start: day, end: value.range.end },
    entries,
    counts: { total, byDomain, byStatus },
  };
}
function overviewDownloads(value) {
  if (!overviewObject(value) || !Array.isArray(value.downloads) || value.downloads.length > 50)
    throw overviewError("invalid-payload");
  const total = overviewCount(value.total);
  const downloads = value.downloads.map((row) => {
    if (
      !overviewObject(row) ||
      (row.resourceRef && String(row.resourceRef).startsWith("adult:")) ||
      (row.progress !== null &&
        (typeof row.progress !== "number" ||
          !Number.isFinite(row.progress) ||
          row.progress < 0 ||
          row.progress > 1))
    )
      throw overviewError("invalid-payload");
    const poster = overviewPoster(row.posterUrl);
    return {
      id: overviewText(row.id, 200),
      title: overviewText(row.title),
      status: overviewText(row.status, 80),
      progress: row.progress,
      failureReason: null,
      grabbedAt: overviewDate(row.grabbedAt),
      completedAt: row.completedAt === null ? null : overviewDate(row.completedAt),
      downloadClientId: null,
      externalClientJobId: null,
      resourceRef: null,
      correlationId: "",
      ...(poster ? { posterUrl: poster } : {}),
    };
  });
  if (total < downloads.length || new Set(downloads.map((row) => row.id)).size !== downloads.length)
    throw overviewError("invalid-payload");
  return {
    downloads,
    total,
    nextCursor: null,
    ...(value.nextSearchAt === undefined
      ? {}
      : { nextSearchAt: value.nextSearchAt === null ? null : overviewDate(value.nextSearchAt) }),
  };
}
async function refreshPeriodicOverview(ports = {}) {
  if (overviewRunning) return;
  overviewRunning = true;
  const load = ports.loadConfig || overviewLoadConfig,
    read = ports.read || overviewRead,
    commit = ports.commit || overviewCommit,
    forget = ports.forget || overviewForget;
  const abort = new AbortController(),
    timer = setTimeout(() => abort.abort(), 20000);
  let config = null;
  try {
    config = await load();
    if (!config) return;
    const before = overviewScope(await read("/auth/session", abort.signal, 65536));
    if (!overviewSame(before, config.scope)) {
      await forget(config);
      return;
    }
    const day = overviewDay(),
      query = new URLSearchParams({
        start: day,
        end: overviewWeekEnd(day),
        monitored: "monitored",
      });
    const [calendar, downloads] = await Promise.all([
      read("/calendar?" + query, abort.signal),
      read("/downloads?state=active&limit=50", abort.signal),
    ]);
    const after = overviewScope(await read("/auth/session", abort.signal, 65536));
    abort.signal.throwIfAborted();
    if (!overviewSame(before, after) || !overviewSame(after, config.scope)) {
      await forget(config);
      return;
    }
    if (day !== overviewDay()) throw overviewError("date-changed");
    const snapshot = {
      version: 1,
      scope: config.scope,
      nonce: config.nonce,
      savedAt: Date.now(),
      day,
      weekly: overviewCalendar(calendar, day),
      downloads: overviewDownloads(downloads),
    };
    if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > OVERVIEW_MAX_BYTES)
      throw overviewError("budget");
    const saved = await commit(config, snapshot);
    if (saved && self.clients?.matchAll) {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const window of windows) window.postMessage({ type: "MEDIARR_OVERVIEW_UPDATED" });
    }
  } catch (error) {
    if (config) {
      if (error.overviewReason === "scope") await forget(config);
      else
        await commit(
          config,
          null,
          ["budget", "invalid-payload", "date-changed"].includes(error.overviewReason)
            ? error.overviewReason
            : "network"
        );
    }
  } finally {
    clearTimeout(timer);
    overviewRunning = false;
  }
}
self.addEventListener("periodicsync", (event) => {
  if (event.tag === OVERVIEW_TAG) event.waitUntil(refreshPeriodicOverview());
});
self.addEventListener("message", (event) => {
  if (event.data?.type === "MEDIARR_OVERVIEW_PROTOCOL" && event.ports?.[0])
    event.ports[0].postMessage({ protocol: 1 });
});
