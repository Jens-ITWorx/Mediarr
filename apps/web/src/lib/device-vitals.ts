/**
 * MA045: real speed on the devices people actually use. Each browser measures itself — largest
 * contentful paint (LCP) on a full page load and the slowest interaction (an INP approximation)
 * per route — and keeps the last samples locally. Nothing is sent anywhere: the System page shows
 * what THIS device measured, and every other device shows its own.
 */
export type VitalMetric = "lcp" | "inp";
export interface VitalSample {
  metric: VitalMetric;
  route: string;
  ms: number;
  at: number;
}

const KEY = "mediarr.device-vitals";
const MAX_SAMPLES = 400;
const PER_ROUTE_METRIC = 30;

/** A route pattern: ids and numbers are folded so /movie/<uuid> pages share one row. */
export function routePattern(pathname: string): string {
  const clean = pathname.split(/[?#]/, 1)[0] || "/";
  return (
    clean
      .split("/")
      .map((part) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(part) || /^\d+$/.test(part) || part.length > 40
          ? ":id"
          : part
      )
      .join("/") || "/"
  );
}

/** Adds a sample, keeping a bounded history per route and metric. */
export function addSample(samples: readonly VitalSample[], sample: VitalSample): VitalSample[] {
  if (!Number.isFinite(sample.ms) || sample.ms < 0 || sample.ms > 120_000) return [...samples];
  const next = [...samples, { ...sample, ms: Math.round(sample.ms) }];
  const same = next.filter((entry) => entry.route === sample.route && entry.metric === sample.metric);
  const drop = new Set(same.slice(0, Math.max(0, same.length - PER_ROUTE_METRIC)));
  return next.filter((entry) => !drop.has(entry)).slice(-MAX_SAMPLES);
}

const p75 = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.75) - 1)]!;
};

export type VitalRating = "good" | "needs-improvement" | "poor";
/** Web Vitals thresholds: LCP 2.5 s / 4 s, INP 200 ms / 500 ms. */
export function rateVital(metric: VitalMetric, ms: number): VitalRating {
  const [good, poor] = metric === "lcp" ? [2500, 4000] : [200, 500];
  return ms <= good ? "good" : ms <= poor ? "needs-improvement" : "poor";
}

export interface RouteVitals {
  route: string;
  lcp: number | null;
  inp: number | null;
  samples: number;
  lastAt: number;
}

/** p75 per route, slowest first, so the page that needs attention is on top. */
export function summarizeVitals(samples: readonly VitalSample[]): RouteVitals[] {
  const routes = new Map<string, VitalSample[]>();
  for (const sample of samples) routes.set(sample.route, [...(routes.get(sample.route) ?? []), sample]);
  return [...routes.entries()]
    .map(([route, list]) => ({
      route,
      lcp: p75(list.filter((entry) => entry.metric === "lcp").map((entry) => entry.ms)),
      inp: p75(list.filter((entry) => entry.metric === "inp").map((entry) => entry.ms)),
      samples: list.length,
      lastAt: Math.max(...list.map((entry) => entry.at)),
    }))
    .sort((a, b) => (b.inp ?? 0) / 200 + (b.lcp ?? 0) / 2500 - ((a.inp ?? 0) / 200 + (a.lcp ?? 0) / 2500));
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readSamples(store: Pick<Storage, "getItem"> | null = storage()): VitalSample[] {
  try {
    const value = JSON.parse(store?.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(value)
      ? value.filter(
          (entry): entry is VitalSample =>
            !!entry &&
            typeof entry === "object" &&
            (entry.metric === "lcp" || entry.metric === "inp") &&
            typeof entry.route === "string" &&
            typeof entry.ms === "number" &&
            typeof entry.at === "number"
        )
      : [];
  } catch {
    return [];
  }
}

function record(sample: VitalSample) {
  const store = storage();
  try {
    store?.setItem(KEY, JSON.stringify(addSample(readSamples(store), sample)));
  } catch {
    /* full or blocked storage: this sample is simply not kept */
  }
}

export function clearSamples(): void {
  try {
    storage()?.removeItem(KEY);
  } catch {
    /* nothing kept */
  }
}

/** Starts measuring in this browser. Safe to call once at start-up; a no-op without the APIs. */
export function startDeviceVitals(): void {
  if (typeof PerformanceObserver === "undefined" || typeof location === "undefined") return;
  const supported = PerformanceObserver.supportedEntryTypes ?? [];
  const firstRoute = routePattern(location.pathname);
  if (supported.includes("largest-contentful-paint")) {
    let lcp = 0;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) lcp = Math.max(lcp, entry.startTime);
    });
    observer.observe({ type: "largest-contentful-paint", buffered: true });
    // LCP is final at the first input or when the page is hidden
    const finish = () => {
      if (lcp > 0) record({ metric: "lcp", route: firstRoute, ms: lcp, at: Date.now() });
      lcp = 0;
      observer.disconnect();
      removeEventListener("pointerdown", finish, true);
      removeEventListener("keydown", finish, true);
    };
    addEventListener("pointerdown", finish, { capture: true, once: true });
    addEventListener("keydown", finish, { capture: true, once: true });
    document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && finish(), { once: true });
  }
  if (supported.includes("event")) {
    // the slowest interaction per route visit, recorded when the route changes or the page hides
    let worst = 0;
    let route = firstRoute;
    const flush = () => {
      if (worst > 0) record({ metric: "inp", route, ms: worst, at: Date.now() });
      worst = 0;
    };
    new PerformanceObserver((list) => {
      const now = routePattern(location.pathname);
      if (now !== route) {
        flush();
        route = now;
      }
      for (const entry of list.getEntries() as (PerformanceEntry & { interactionId?: number })[])
        if (entry.interactionId) worst = Math.max(worst, entry.duration);
    }).observe({ type: "event", buffered: true, durationThreshold: 40 } as PerformanceObserverInit);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  }
}
