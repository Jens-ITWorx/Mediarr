import { t } from "../i18n/messages.js";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "./api.js";
import { useSession } from "../auth.js";

/**
 * Dashboard layout (master TODO 325): the order and visibility of the Home blocks, per browser.
 * Health and incident banners are not part of the layout: they always lead the page.
 */
export const DASHBOARD_BLOCKS = [
  { id: "ledger", get label() { return t("homePage.acquisitionLedger"); } },
  // SN007 / OP024: what the automation did overnight or while you were away
  { id: "digest", get label() { return t("activityDigest.blockLabel"); } },
  { id: "thisWeek", get label() { return t("homePage.thisWeek"); } },
  // FE008/FE018/FE044/FE045/FE058: suggestions from your own library (admins)
  { id: "suggestions", get label() { return t("insights.suggestions.title"); } },
  { id: "recentMovies", get label() { return t("homePage.recentlyAddedMovies"); } },
  { id: "recentSeries", get label() { return t("homePage.recentlyAddedSeries"); } },
  { id: "outcomes", get label() { return t("residual.transfer_outcomes_and_system_health_74d668"); } },
  { id: "activity", get label() { return t("musicTrackFiles.activity"); } },
  // SN119: shown only to admins during Observe/Shadow (the page passes it as unavailable otherwise)
  { id: "shadowDiff", get label() { return t("shadowSummary.homeTitle"); } },
] as const;
export type DashboardBlockId = (typeof DASHBOARD_BLOCKS)[number]["id"];
export interface DashboardLayout {
  order: DashboardBlockId[];
  hidden: DashboardBlockId[];
  /** SN005: an own order and visibility under 768 px; absent = derived from the desktop layout */
  phone?: { order: DashboardBlockId[]; hidden: DashboardBlockId[] };
}
const KEY = "mediarr.dashboard.layout";
const IDS = DASHBOARD_BLOCKS.map((block) => block.id) as DashboardBlockId[];

/** A stored layout keeps its known blocks in order and appends blocks added since. */
export function normalizeLayout(raw: unknown): DashboardLayout {
  const value = raw && typeof raw === "object" ? (raw as Partial<DashboardLayout>) : {};
  const known = (list: unknown) =>
    Array.isArray(list)
      ? list.filter((id): id is DashboardBlockId => IDS.includes(id as DashboardBlockId))
      : [];
  const order = [...new Set(known(value.order))];
  const layout: DashboardLayout = {
    order: [...order, ...IDS.filter((id) => !order.includes(id))],
    hidden: [...new Set(known(value.hidden))],
  };
  const phone = value.phone && typeof value.phone === "object" ? (value.phone as Partial<DashboardLayout>) : null;
  if (phone) {
    const phoneOrder = [...new Set(known(phone.order))];
    layout.phone = {
      order: [...phoneOrder, ...IDS.filter((id) => !phoneOrder.includes(id))],
      hidden: [...new Set(known(phone.hidden))],
    };
  }
  return layout;
}

/**
 * SN005: on a phone, what you check on the go leads: transfers in flight and this week, then the
 * rest in the desktop order. Attention and health banners are not blocks; they lead every layout.
 */
export const PHONE_FIRST: readonly DashboardBlockId[] = ["ledger", "thisWeek"];

/** The layout Start follows under 768 px: the saved phone layout, else one derived from desktop. */
export function phoneLayout(layout: DashboardLayout): DashboardLayout {
  if (layout.phone) return { order: [...layout.phone.order], hidden: [...layout.phone.hidden] };
  return {
    order: [...PHONE_FIRST, ...layout.order.filter((id) => !PHONE_FIRST.includes(id))],
    hidden: [...layout.hidden],
  };
}

/** Store a phone layout beside the desktop one (null = follow the desktop layout again). */
export function withPhoneLayout(layout: DashboardLayout, phone: DashboardLayout | null): DashboardLayout {
  const desktop: DashboardLayout = { order: layout.order, hidden: layout.hidden };
  return phone ? { ...desktop, phone: { order: [...phone.order], hidden: [...phone.hidden] } } : desktop;
}

const PHONE_QUERY = "(max-width: 767px)";
/** Whether the viewport is phone-sized right now (follows rotation and resizing). */
export function usePhoneWidth(): boolean {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window === "undefined" || !window.matchMedia) return () => undefined;
      const query = window.matchMedia(PHONE_QUERY);
      query.addEventListener("change", notify);
      return () => query.removeEventListener("change", notify);
    },
    () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(PHONE_QUERY).matches : false),
    () => false
  );
}

export function moveBlock(
  layout: DashboardLayout,
  id: DashboardBlockId,
  delta: -1 | 1
): DashboardLayout {
  const order = [...layout.order];
  const from = order.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= order.length) return layout;
  [order[from], order[to]] = [order[to]!, order[from]!];
  return { ...layout, order };
}

/** SN010: hide one block from its own menu (idempotent). */
export function hideBlock(layout: DashboardLayout, id: DashboardBlockId): DashboardLayout {
  return layout.hidden.includes(id) ? layout : { ...layout, hidden: [...layout.hidden, id] };
}

/**
 * SN012: the blocks Start draws, in the configured order. A hidden block comes back for as long as
 * it holds something critical (for example a stuck import); it is marked so the page can say why.
 * Only an explicit `true` resurfaces a block: unknown or failed reads keep the owner's choice.
 * A block that does not apply right now (`unavailable`, for example the Shadow differences outside
 * Observe/Shadow) is left out entirely, whatever the layout says.
 */
export function renderedDashboardBlocks(
  layout: DashboardLayout,
  critical: Partial<Record<DashboardBlockId, boolean>>,
  unavailable: readonly DashboardBlockId[] = []
): { id: DashboardBlockId; resurfaced: boolean }[] {
  return layout.order.flatMap((id): { id: DashboardBlockId; resurfaced: boolean }[] => {
    if (unavailable.includes(id)) return [];
    if (!layout.hidden.includes(id)) return [{ id, resurfaced: false }];
    return critical[id] === true ? [{ id, resurfaced: true }] : [];
  });
}

/**
 * SN004: where the Start layout currently lives. `server` = saved for this account (every device
 * shows it); `local` = only this browser has it so far; `observe` = the server refused the save
 * because Observe holds every change, so this browser keeps its own copy; `failed` = the save did
 * not reach the server for another reason (the browser copy still applies).
 */
export type DashboardLayoutSync = "server" | "local" | "observe" | "failed";

/** The account's saved layout, or null when the server has none (or answers something else). */
export function serverLayout(response: unknown): DashboardLayout | null {
  const value = response && typeof response === "object" ? (response as { layout?: unknown }).layout : null;
  return value && typeof value === "object" ? normalizeLayout(value) : null;
}

/** A refused save under Observe is told apart from any other failure. */
export function layoutSaveOutcome(error: unknown): Exclude<DashboardLayoutSync, "server" | "local"> {
  const code = (error as { apiError?: { code?: unknown } } | null)?.apiError?.code;
  return code === "EFFECT_DENIED" ? "observe" : "failed";
}

function readLocalLayout(): DashboardLayout {
  try {
    return normalizeLayout(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    return normalizeLayout(null);
  }
}

function writeLocalLayout(layout: DashboardLayout): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(layout));
  } catch {
    /* private mode — the layout lasts for this page load */
  }
}

export function useDashboardLayout(): [DashboardLayout, (next: DashboardLayout) => void, DashboardLayoutSync] {
  const [layout, setLayout] = useState<DashboardLayout>(readLocalLayout);
  const [sync, setSync] = useState<DashboardLayoutSync>("local");
  const touched = useRef(false);
  // The saved layout arrives with the session read (no extra request); an older server sends none.
  const session = useSession();
  const preferences = session.data?.preferences;
  useEffect(() => {
    // a change made on this page is newer than what the session carried
    if (touched.current || !preferences) return;
    const saved = serverLayout(preferences.homeLayout ? { layout: preferences.homeLayout } : null);
    if (!saved) return;
    setLayout(saved);
    writeLocalLayout(saved);
    setSync("server");
  }, [preferences]);
  const persist = (next: DashboardLayout) => {
    touched.current = true;
    setLayout(next);
    writeLocalLayout(next);
    api<unknown>("/account/home-layout", { method: "PUT", body: JSON.stringify(next) })
      .then(() => setSync("server"))
      .catch((error: unknown) => setSync(layoutSaveOutcome(error)));
  };
  return [layout, persist, sync];
}

