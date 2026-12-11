import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** Master TODO 330 — the service worker never intercepts the API or a mutation. */
const source = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "sw.js"),
  "utf8"
);

describe("share target (SN121)", () => {
  it("registers Mediarr as a GET share target on Start with title, text and url", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "manifest.webmanifest"), "utf8")
    ) as { share_target?: unknown };
    expect(manifest.share_target).toEqual({ action: "/", method: "GET", params: { title: "title", text: "text", url: "url" } });
  });
});

interface ShownNotification {
  title: string;
  options: { body: string; tag?: string; data: { url: string } };
}

interface FakeWindow {
  url: string;
  focus: () => Promise<unknown>;
  navigate?: (url: string) => Promise<unknown>;
  /** whether this worker controls the window (default true) */
  controlled?: boolean;
}

function load(windows: FakeWindow[] = []) {
  const handlers: Record<string, (event: unknown) => void> = {};
  const shown: ShownNotification[] = [];
  const opened: string[] = [];
  const scope = {
    location: { origin: "https://mediarr.example" },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      (handlers[type] = handler),
    skipWaiting: () => Promise.resolve(),
    registration: {
      showNotification: (title: string, options: ShownNotification["options"]) => {
        shown.push({ title, options });
        return Promise.resolve();
      },
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: (options: { includeUncontrolled?: boolean } = {}) =>
        Promise.resolve(
          options.includeUncontrolled ? windows : windows.filter((w) => w.controlled !== false)
        ),
      openWindow: (url: string) => {
        opened.push(url);
        return Promise.resolve(null);
      },
    },
  };
  const cache = { put: () => Promise.resolve(), addAll: () => Promise.resolve() };
  const caches = {
    match: () => Promise.resolve(undefined),
    open: () => Promise.resolve(cache),
    keys: () => Promise.resolve([]),
    delete: () => Promise.resolve(true),
  };
  new Function("self", "caches", "fetch", source)(scope, caches, () =>
    Promise.resolve(new Response("x"))
  );
  return Object.assign(handlers, { shown, opened });
}

async function push(data: unknown) {
  const sw = load();
  let pending: Promise<unknown> = Promise.resolve();
  sw.push!({
    data: { json: () => (typeof data === "string" ? JSON.parse(data) : data) },
    waitUntil: (p: Promise<unknown>) => (pending = p),
  });
  await pending;
  return sw.shown;
}

async function click(url: unknown, windows: Parameters<typeof load>[0] = []) {
  const sw = load(windows);
  let pending: Promise<unknown> = Promise.resolve();
  let closed = false;
  sw.notificationclick!({
    notification: { data: { url }, close: () => (closed = true) },
    waitUntil: (p: Promise<unknown>) => (pending = p),
  });
  await pending;
  return { opened: sw.opened, closed };
}

describe("push buttons and poster (SN086, VI085)", () => {
  const ref = "movie:11111111-2222-4333-8444-555555555555";
  it("offers retry only as a same-origin authenticated-app handoff", async () => {
    const url = "/?pushAction=retry&jobId=11111111-2222-4333-8444-555555555555";
    const shown = await push({ title: "Task failed", actions: [{ id: "retry", url }] });
    const options = shown[0]!.options as unknown as { actions: { action: string; title: string }[]; data: { actions: Record<string, string> } };
    expect(options.actions).toEqual([{ action: "retry", title: "Retry" }]);
    expect(options.data.actions.retry).toBe(`https://mediarr.example${url}`);
    const sw = load(); let pending: Promise<unknown> = Promise.resolve();
    sw.notificationclick!({ action: "retry", notification: { data: options.data, close: () => undefined }, waitUntil: (value: Promise<unknown>) => { pending = value; } });
    await pending;
    expect(sw.opened).toEqual([`https://mediarr.example${url}`]);
  });
  it("shows known same-origin buttons and Mediarr's own poster, and drops anything else", async () => {
    const shown = await push({
      title: "Dune · Import failed",
      url: "/movie/x",
      image: "/api/v1/artwork/poster/11111111-2222-4333-8444-555555555555",
      actions: [
        { id: "open", url: "/movie/x" },
        { id: "search", url: `/?pushAction=search&ref=${encodeURIComponent(ref)}` },
        { id: "delete", url: "/api/v1/movies/x" },
      ],
    });
    const options = shown[0]!.options as unknown as { actions: { action: string; title: string }[]; image: string; data: { actions: Record<string, string> } };
    expect(options.actions.map((action) => action.action)).toEqual(["open", "search"]);
    expect(options.image).toBe("https://mediarr.example/api/v1/artwork/poster/11111111-2222-4333-8444-555555555555");
    expect(options.data.actions.search).toContain("pushAction=search");
    const remote = await push({ title: "x", image: "https://cdn.example/poster.jpg", actions: [{ id: "open", url: "https://evil.example/" }] });
    const remoteOptions = remote[0]!.options as unknown as { image?: string; data: { actions: Record<string, string> } };
    expect(remoteOptions.image).toBeUndefined();
    // a cross-origin button URL falls back to the app root, never another site
    expect(remoteOptions.data.actions.open).toBe("https://mediarr.example/");
  });

  it("a button opens its own page; the notification body opens the item", async () => {
    const sw = load();
    let pending: Promise<unknown> = Promise.resolve();
    sw.notificationclick!({
      action: "search",
      notification: { data: { url: "https://mediarr.example/movie/x", actions: { search: "https://mediarr.example/?pushAction=search&ref=x" } }, close: () => undefined },
      waitUntil: (p: Promise<unknown>) => (pending = p),
    });
    await pending;
    expect(sw.opened).toEqual(["https://mediarr.example/?pushAction=search&ref=x"]);
  });
});

const intercepted = (url: string, init: { method?: string; mode?: string } = {}) => {
  const handlers = load();
  let responded = false;
  handlers.fetch!({
    request: { url, method: init.method ?? "GET", mode: init.mode ?? "cors" },
    respondWith: () => (responded = true),
  });
  return responded;
};

describe("service worker", () => {
  it("passes API, compat and mutation requests straight to the network", () => {
    expect(intercepted("https://mediarr.example/api/v1/movies")).toBe(false);
    expect(intercepted("https://mediarr.example/compat/radarr/api/v3/movie")).toBe(false);
    expect(intercepted("https://mediarr.example/assets/app.js", { method: "POST" })).toBe(false);
    expect(intercepted("https://elsewhere.example/assets/app.js")).toBe(false);
    // token-scoped feeds and other server pages never become the offline shell
    expect(
      intercepted("https://mediarr.example/feeds/calendar.ics?token=x", { mode: "navigate" })
    ).toBe(false);
    expect(intercepted("https://mediarr.example/metrics", { mode: "navigate" })).toBe(false);
  });

  it("serves navigations and hashed assets (offline shell)", () => {
    expect(intercepted("https://mediarr.example/movies", { mode: "navigate" })).toBe(true);
    expect(intercepted("https://mediarr.example/assets/index-abc123.js")).toBe(true);
    expect(intercepted("https://mediarr.example/manifest.webmanifest")).toBe(false);
  });

  it("never intercepts the API or a mutation even after a push handler is registered", () => {
    const handlers = load();
    expect(typeof handlers.push).toBe("function");
    expect(typeof handlers.notificationclick).toBe("function");
    expect(intercepted("https://mediarr.example/api/v1/notifications/webpush/subscriptions", { method: "POST" })).toBe(false);
  });

  it("shows exactly the title, body and tag the server sent", async () => {
    const shown = await push({ title: "Mediarr: Download stalled", body: "No progress for 30 min", tag: "incident-1", url: "/activity" });
    expect(shown).toEqual([
      {
        title: "Mediarr: Download stalled",
        options: expect.objectContaining({
          body: "No progress for 30 min",
          tag: "incident-1",
          data: { url: "https://mediarr.example/activity" },
        }),
      },
    ]);
  });

  it("stays silent while a Mediarr window is focused and visible (MA113)", async () => {
    const window = (focused: boolean, visibilityState: string) =>
      ({ url: "https://mediarr.example/", focus: () => Promise.resolve(null), focused, visibilityState }) as FakeWindow;
    const deliver = async (windows: FakeWindow[]) => {
      const sw = load(windows);
      let pending: Promise<unknown> = Promise.resolve();
      sw.push!({ data: { json: () => ({ title: "t", body: "b" }) }, waitUntil: (p: Promise<unknown>) => (pending = p) });
      await pending;
      return sw.shown.length;
    };
    expect(await deliver([window(true, "visible")])).toBe(0);
    expect(await deliver([window(false, "visible")])).toBe(1);
    expect(await deliver([window(true, "hidden")])).toBe(1);
    expect(await deliver([])).toBe(1);
  });

  it("falls back to a generic notification for an unreadable payload and drops cross-origin URLs", async () => {
    const sw = load();
    let pending: Promise<unknown> = Promise.resolve();
    sw.push!({ data: { json: () => { throw new Error("not json"); } }, waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
    expect(sw.shown[0]!.title).toBe("Mediarr");
    expect(sw.shown[0]!.options.body).toBe("");
    const evil = await push({ title: "x", body: "y", url: "https://evil.example/phish" });
    expect(evil[0]!.options.data.url).toBe("https://mediarr.example/");
    const protocolRelative = await push({ title: "x", body: "y", url: "//evil.example/phish" });
    expect(protocolRelative[0]!.options.data.url).toBe("https://mediarr.example/");
  });

  it("a click focuses an open Mediarr window, or opens the same-origin URL", async () => {
    const opened = await click("https://mediarr.example/movie/abc");
    expect(opened).toEqual({ opened: ["https://mediarr.example/movie/abc"], closed: true });
    expect((await click("https://evil.example/")).opened).toEqual(["https://mediarr.example/"]);

    const navigated: string[] = [];
    let focused = 0;
    const win = {
      url: "https://mediarr.example/movies",
      focus: () => {
        focused++;
        return Promise.resolve(win);
      },
      navigate: (url: string) => {
        navigated.push(url);
        return Promise.resolve(win);
      },
    };
    const other = { url: "https://elsewhere.example/", focus: () => Promise.resolve(other) };
    const result = await click("https://mediarr.example/activity", [other, win]);
    expect(result.opened).toEqual([]);
    expect(focused).toBe(1);
    expect(navigated).toEqual(["https://mediarr.example/activity"]);
  });

  it("opens a new window when the only Mediarr window is not controlled by the worker", async () => {
    let navigated = 0;
    const uncontrolled: FakeWindow = {
      url: "https://mediarr.example/movies",
      controlled: false,
      focus: () => Promise.resolve(uncontrolled),
      navigate: () => {
        navigated++;
        return Promise.reject(new TypeError("not controlled"));
      },
    };
    const result = await click("https://mediarr.example/activity", [uncontrolled]);
    expect(result.opened).toEqual(["https://mediarr.example/activity"]);
    expect(navigated).toBe(0);
  });

  it("falls back to opening a window when navigate() rejects, keeping the same-origin URL", async () => {
    const win: FakeWindow = {
      url: "https://mediarr.example/movies",
      focus: () => Promise.resolve(win),
      navigate: () => Promise.reject(new TypeError("navigation failed")),
    };
    expect((await click("https://mediarr.example/activity", [win])).opened).toEqual([
      "https://mediarr.example/activity",
    ]);
    expect((await click("https://evil.example/phish", [win])).opened).toEqual([
      "https://mediarr.example/",
    ]);
    // a window without navigate() support, or whose focus fails, also opens a new one
    const noNavigate: FakeWindow = { url: "https://mediarr.example/", focus: () => Promise.resolve(null) };
    expect((await click("/activity", [noNavigate])).opened).toEqual(["https://mediarr.example/activity"]);
    const focusFails: FakeWindow = {
      url: "https://mediarr.example/",
      focus: () => Promise.reject(new Error("no activation")),
      navigate: () => Promise.resolve(null),
    };
    expect((await click("/activity", [focusFails])).opened).toEqual(["https://mediarr.example/activity"]);
  });
});

async function fetchAsset(response: Response) {
  const handlers: Record<string, (event: unknown) => void> = {};
  const puts: string[] = [];
  const scope = {
    location: { origin: "https://mediarr.example" },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      (handlers[type] = handler),
    clients: {},
    registration: {},
  };
  const cache = {
    put: (request: { url: string }) => {
      puts.push(request.url);
      return Promise.resolve();
    },
  };
  const caches = {
    match: () => Promise.resolve(undefined),
    open: () => Promise.resolve(cache),
  };
  new Function("self", "caches", "fetch", source)(scope, caches, () => Promise.resolve(response));
  let served: Promise<Response> | null = null;
  handlers.fetch!({
    request: { url: "https://mediarr.example/assets/page-old123.js", method: "GET", mode: "cors" },
    respondWith: (p: Promise<Response>) => (served = p),
  });
  const result = await served!;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { result, puts };
}

describe("service worker asset cache (audit W10)", () => {
  it("never caches an HTML answer under an asset URL", async () => {
    const html = await fetchAsset(
      new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } })
    );
    expect(html.result.headers.get("content-type")).toContain("text/html");
    expect(html.puts).toEqual([]);
    const js = await fetchAsset(
      new Response("export {}", { headers: { "content-type": "text/javascript" } })
    );
    expect(js.puts).toEqual(["https://mediarr.example/assets/page-old123.js"]);
  });
});
