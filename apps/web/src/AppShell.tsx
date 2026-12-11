import { ObserveIntentOffer } from "./components/ObserveIntents.js";
import { PeriodicOverviewPreference } from "./components/PeriodicOverviewPreference.js";
import { DirtyFormNavigationGuard } from "./components/DirtyFormActions.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { IdlePrefetch } from "./components/IdlePrefetch.js";
import { useQuery } from "@tanstack/react-query";
import { useAdultQueryPurge, useLogout, useSession, useSetupStatus } from "./auth.js";
import { statusLabel } from "./lib/status-catalog.js";
import { CredentialsPage } from "./pages/LoginPage.js";
import { t, type MessageKey } from "./i18n/messages.js";
import { CommandPalette, PALETTE_OPEN_EVENT } from "./components/CommandPalette.js";
import { paletteParam } from "./lib/palette-query.js";
import {
  SHARE_PARAMS,
  pastedTitleLink,
  pasteOpensPalette,
  sharedTitleQuery,
} from "./lib/paste-link.js";
import { isRecentDetailPath, storeRecentPage } from "./lib/recent-pages.js";
import { KeyboardShortcuts } from "./components/KeyboardShortcuts.js";
import { SettingsContext } from "./components/SettingsContext.js";
import { api } from "./lib/api.js";
import { contentLayoutForPath } from "./lib/content-layout.js";
import type { HealthResponse, VersionResponse } from "@mediarr/contracts";
import { UiIcon } from "./components/UiIcon.js";
import { ConfirmHost } from "./components/ConfirmHost.js";
import { ToastHost, toast } from "./components/ToastHost.js";
import { AppNotices } from "./components/AppNotices.js";
import { ReleaseFileDrop } from "./components/ReleaseFileDrop.js";
import { BackgroundJobWatcher } from "./components/JobFeedback.js";
import { RouteLoadingBar } from "./components/RouteLoadingBar.js";
import { setDocumentHeading } from "./lib/document-title.js";
import {
  navFlyoutPosition,
  navGroupProblems,
  nextNavIndex,
  rovingNavTarget,
} from "./lib/nav-keys.js";
import { usePhoneWidth } from "./lib/dashboard-layout.js";
import {
  isMobileAdminPath,
  mobileAdminNavigation,
  mobileAdminReachable,
} from "./lib/mobile-admin-navigation.js";
import { UI_DENSITIES, useUiDensity } from "./lib/density.js";
import { UI_LOCALES, readUiLocale, setUiLocale } from "./i18n/locale.js";
import { modeCapabilities, useObserveMode, useRuntimeMode } from "./lib/observe-mode.js";
import { isNewDeployment, takeReturnTo } from "./lib/shell-continuity.js";
import { partialScopeDomain, takeoverDomainRows } from "./lib/takeover-domains.js";
import { Avatar, Button, SelectInput } from "./components/ui/index.js";
import { useLandscapeChromeHiding } from "./lib/landscape-chrome.js";
import { NightThemeChoice } from "./components/NightThemeChoice.js";
import {
  DATA_SAVER_CHOICES,
  readDataSaverChoice,
  setDataSaverChoice,
  type DataSaverChoice,
} from "./lib/data-saver.js";
import { StepUpStatus } from "./components/StepUpStatus.js";
import { Tooltip } from "./components/ui/Tooltip.js";
import { ConnectionNotice } from "./components/ConnectionNotice.js";
import { SessionExpiryNotice } from "./components/SessionExpiryNotice.js";
import { HeldBackCounter } from "./components/HeldBackCounter.js";
import { useShellPreferences } from "./lib/shell-preferences.js";
import { ShellIntro, TOUR_REQUEST_EVENT } from "./components/ShellIntro.js";
import { QuietHoursChip } from "./components/QuietHoursChip.js";
import { dropNavItem, moveNavItem, orderNavItems } from "./lib/nav-order.js";
import {
  accountMediaTypes,
  navAllowedForMediaTypes,
  type AccountMediaType,
} from "./lib/account-media-types.js";
import { StrongSignInOffer } from "./components/StrongSignInOffer.js";
import { SidebarThroughput } from "./components/SidebarThroughput.js";
import { ExpiryDraftOffer } from "./components/ExpiryDraftOffer.js";
import { ReadOnlyRoleNote, ViewAsRoleBar, ViewAsRoleChooser } from "./components/ViewAsRole.js";
import { backupSignal } from "./lib/backup-signal.js";
import { useSystemBackClose } from "./lib/system-back.js";
import {
  ROUTE_HEADING_WAIT_MS,
  shouldMoveFocusAfterNavigation,
  snapshotFocus,
} from "./lib/route-focus.js";

/** MA107: the first result link of a poster grid on the current page. */
const RESULTS_LINK = "[data-results] a[href]";
const SIDEBAR_STORAGE_KEY = "mediarr.shell.sidebar-collapsed";

/**
 * SN113: the takeover state per media type, read-only. Observe, Shadow and Full need no extra read;
 * Partial reads the reviewed scope (admin-only) and only while the list is open.
 */
function TakeoverDomainList({ globalMode, id }: { globalMode: string | undefined; id: string }) {
  const session = useSession();
  const actor = session.data?.user?.id;
  const admin = session.data?.user?.role === "admin";
  const needsScope = globalMode === "partial";
  const takeover = useQuery({
    queryKey: ["takeover-domains", actor, "admin"],
    queryFn: ({ signal }) => api<unknown>("/migration/takeover", { signal }),
    enabled: needsScope && admin && typeof actor === "string",
    staleTime: 15_000,
    retry: false,
  });
  const partialDomain = needsScope && takeover.isSuccess ? partialScopeDomain(takeover.data) : null;
  const rows = takeoverDomainRows(globalMode, partialDomain);
  const unknownReason =
    !needsScope || partialDomain !== null
      ? null
      : !admin
        ? t("shell.takeover.adminOnly")
        : takeover.isPending
          ? t("common.loading")
          : t("shell.takeover.unreadable");
  return (
    <div id={id} className="border-b border-rule bg-raised px-4 py-2">
      <ul className="mx-auto grid max-w-3xl gap-x-6 gap-y-1 sm:grid-cols-2">
        {rows.map((row) => (
          <li key={row.domain} className="flex items-baseline justify-between gap-3 text-meta">
            <span className="text-ink">{t(`wanted.domain.${row.domain}`)}</span>
            <span
              className={
                row.mode === "partial" || row.mode === "full"
                  ? "font-medium text-ink"
                  : "text-ink-2"
              }
            >
              {t(`shell.takeover.mode.${row.mode}`)}
            </span>
          </li>
        ))}
      </ul>
      {unknownReason && (
        <p className="mx-auto mt-1 max-w-3xl text-meta text-ink-3">{unknownReason}</p>
      )}
    </div>
  );
}

function RuntimeModeBanner() {
  const mode = useRuntimeMode();
  const observe = useObserveMode();
  const [domainsOpen, setDomainsOpen] = useState(false);
  const m = mode.data?.semantics.mode;
  const observing = observe.data?.observe === true;
  const abnormalMode = Boolean(m) && m !== "normal";
  const capabilities = modeCapabilities(mode.data?.semantics);
  // MA112: until both states are known the bar's height is held, so the page does not jump down
  // under a thumb once the status arrives. An answer of "normal" releases it.
  if ((mode.isPending || observe.isPending) && !abnormalMode && !observing)
    return (
      <div aria-hidden="true" className="invisible border-b border-l-[3px] px-4 py-1.5 text-meta">
        {" "}
      </div>
    );
  if (!abnormalMode && !observing) return null;
  const safe = m === "safe";
  const takeoverMode = observe.data?.takeoverMode;
  const partial = takeoverMode === "partial";
  const takeoverMessage = partial ? t("shell.mode.partial") : t("shell.mode.observe");
  const message = abnormalMode
    ? t(safe ? "shell.mode.safe" : "shell.mode.named", { mode: m ?? "" })
    : takeoverMessage;
  const showDomains = observing && typeof takeoverMode === "string";
  return (
    <div>
      <div
        // A calm bar, not a band of brand-coloured warning: the stripe carries the tone.
        // VI103: on the light theme the bar takes a faint tint of its tone, so it does not vanish into
        // the white header; the dark theme keeps its neutral surface.
        className={`flex flex-wrap items-center justify-center gap-x-2 border-b border-l-[3px] border-b-rule px-4 py-1.5 text-meta font-medium text-ink-2 dark:bg-overlay ${safe ? "border-l-danger bg-danger/8" : "border-l-warning bg-warning/10"}`}
      >
        <span role="status" aria-live="polite" className="flex items-center gap-2">
          <UiIcon
            name={safe ? "shield" : "visibility"}
            className={`text-meta ${safe ? "text-danger" : "text-ink-2"}`}
          />
          <span>
            {message}
            {abnormalMode && observing ? ` · ${takeoverMessage}` : ""}
            {/* SN117: a special mode says what you can still do, not only that it is on */}
            {abnormalMode && capabilities && (
              <span className="hidden text-ink-3 sm:inline">
                {" · "}
                <span>
                  {t("shell.mode.works", {
                    list: capabilities.works.map((key) => t(`shell.mode.cap.${key}`)).join(", "),
                  })}
                </span>
                {capabilities.stopped.length > 0 && (
                  <>
                    {" · "}
                    <span>
                      {t("shell.mode.stopped", {
                        list: capabilities.stopped
                          .map((key) => t(`shell.mode.cap.${key}`))
                          .join(", "),
                      })}
                    </span>
                  </>
                )}
              </span>
            )}
          </span>
        </span>
        {/* SN113: the takeover state per media type, opened on request */}
        {showDomains && (
          <button
            type="button"
            aria-expanded={domainsOpen}
            aria-controls="takeover-domain-list"
            onClick={() => setDomainsOpen((open) => !open)}
            className="inline-flex min-h-8 items-center gap-1 rounded-control px-1.5 text-meta font-medium text-ink underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-accent"
          >
            {t("shell.takeover.perType")}
            <UiIcon name={domainsOpen ? "expand_less" : "expand_more"} className="text-meta" />
          </button>
        )}
      </div>
      {showDomains && domainsOpen && (
        <TakeoverDomainList globalMode={takeoverMode} id="takeover-domain-list" />
      )}
    </div>
  );
}

export interface NavItem {
  key?: MessageKey;
  label?: string;
  to: string;
  /** shown only when the session grants this private feature (TODO 259) */
  requires?: "adult";
  adminOnly?: boolean;
}

export interface NavGroup {
  labelKey: MessageKey | null;
  /** Stable, untranslated group id (expanded-state key and region id). */
  id: string;
  ariaKey: MessageKey;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    labelKey: null,
    id: "Overview",
    ariaKey: "nav.section.overview",
    items: [{ key: "nav.home", to: "/" }],
  },
  {
    labelKey: "nav.section.library",
    id: "Library",
    ariaKey: "nav.section.library",
    items: [
      { key: "nav.movies", to: "/movies" },
      { key: "nav.series", to: "/series" },
      { key: "nav.collections", to: "/collections" },
      { key: "nav.music", to: "/music" },
      { key: "nav.games", to: "/games" },
      { key: "nav.books", to: "/books" },
      { key: "nav.audiobooks", to: "/audiobooks" },
      { key: "nav.comics", to: "/comics" },
      { key: "nav.podcasts", to: "/podcasts" },
      { key: "nav.periodicals", to: "/periodicals" },
      { key: "nav.creators", to: "/creators" },
      { key: "nav.adult", to: "/adult", requires: "adult" },
    ],
  },
  // AU-B01: Werk holds what is used daily; setting up and repairing moved to Beheer, which starts
  // closed like Systeem. Every page keeps its address; only its place in the menu changed.
  {
    labelKey: "nav.section.workflow",
    id: "Workflow",
    ariaKey: "nav.section.workflow",
    items: [
      { key: "nav.wanted", to: "/wanted" },
      { key: "nav.calendar", to: "/calendar" },
      { key: "nav.downloads", to: "/downloads" },
      { key: "nav.activity", to: "/activity" },
      { key: "nav.subtitles", to: "/subtitles" },
      { key: "nav.discover", to: "/explorer" },
    ],
  },
  {
    labelKey: "nav.section.configuration",
    id: "Configuration",
    ariaKey: "nav.section.configuration",
    items: [
      { key: "nav.settings", to: "/settings" },
      { key: "onboardingPage.guidedSetup", to: "/onboarding", adminOnly: true },
      { key: "nav.workbench", to: "/workbench" },
      { key: "nav.recovery", to: "/recovery" },
      { key: "nav.restoreRebuild", to: "/restore-rebuild" },
      { key: "nav.indexers", to: "/indexers" },
      { key: "nav.importLists", to: "/import-lists" },
      { key: "nav.integrations", to: "/integrations" },
      { key: "nav.storage", to: "/storage" },
      { key: "nav.studio", to: "/studio" },
    ],
  },
  {
    labelKey: "nav.section.system",
    id: "System",
    ariaKey: "nav.section.system",
    items: [
      { key: "nav.system", to: "/system" },
      { key: "nav.operations", to: "/operations" },
      { key: "nav.security", to: "/security" },
      { key: "nav.migration", to: "/migration" },
      { key: "nav.plugins", to: "/extensions" },
      { key: "nav.policy", to: "/policy" },
      { key: "nav.shadow", to: "/shadow" },
    ],
  },
];

/** Public navigation (the command palette and route checks). */
export const ALL_NAV = NAV_GROUPS.flatMap((g) => g.items).filter((item) => !item.requires && !item.adminOnly);

/** Whether a nav item is visible to this session. */
export function navItemVisible(
  item: NavItem,
  features: { adult: boolean } | undefined,
  mediaTypes: readonly AccountMediaType[] | null = null,
  admin = false
): boolean {
  // SN097: an account set to a few media types sees only their library pages
  return (
    (!item.adminOnly || admin) &&
    (!item.requires || features?.[item.requires] === true) &&
    navAllowedForMediaTypes(item.to, mediaTypes)
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const phone = usePhoneWidth(),
    navigationGroups = mobileAdminNavigation(NAV_GROUPS, phone);
  const [mobileAdminOpen, setMobileAdminOpen] = useState(false);
  // A session that loses the adult feature drops cached adult data on every page (TODO 259).
  useAdultQueryPurge();
  const setupStatus = useSetupStatus();
  const logout = useLogout();
  const [uiDensity, setUiDensity] = useUiDensity();
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  // SN024: the collapsed sidebar shows a group's name and labels beside it on hover or focus
  const [navFlyout, setNavFlyout] = useState<{ groupId: string; top: number; left: number } | null>(
    null
  );
  const navFlyoutClose = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(navFlyoutClose.current), []);
  const menuRef = useRef<HTMLElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuCloseRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  // MA078: short landscape phones hide the top bar while scrolling down
  useLandscapeChromeHiding();
  const [paletteOpen, setPaletteOpenState] = useState(false);
  const [paletteSeed, setPaletteSeed] = useState<string | null>(null);
  const setPaletteOpen = useCallback((next: boolean) => {
    setPaletteOpenState(next);
    if (!next) setPaletteSeed(null);
  }, []);
  const openPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);
  // SN052, SN063: a search handed over by the browser (?palette=…) or by a page opens the palette.
  useEffect(() => {
    const openWith = (query: string) => {
      setPaletteSeed(query);
      setPaletteOpenState(true);
    };
    const fromUrl = paletteParam(window.location.search);
    if (fromUrl) {
      const url = new URL(window.location.href);
      url.searchParams.delete("palette");
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`
      );
      openWith(fromUrl);
    }
    // SN121: a title shared to the installed app (manifest share_target) opens the search on it,
    // from where the film and series lists offer Add; the shared parameters leave the address.
    const shared = sharedTitleQuery(window.location.pathname, window.location.search);
    if (shared) {
      const url = new URL(window.location.href);
      for (const name of SHARE_PARAMS) url.searchParams.delete(name);
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`
      );
      openWith(shared);
    }
    const onEvent = (event: Event) => {
      const query = (event as CustomEvent<unknown>).detail;
      openWith(typeof query === "string" ? query.slice(0, 200) : "");
    };
    window.addEventListener(PALETTE_OPEN_EVENT, onEvent);
    // SN031: a pasted IMDb, TMDB or TVDB link outside any field opens the palette on that title
    const onPaste = (event: ClipboardEvent) => {
      if (!pasteOpensPalette(event.target instanceof Element ? event.target : null)) return;
      const id = pastedTitleLink(event.clipboardData?.getData("text") ?? "");
      if (!id) return;
      event.preventDefault();
      openWith(id);
    };
    document.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener(PALETTE_OPEN_EVENT, onEvent);
      document.removeEventListener("paste", onPaste);
    };
  }, []);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    Library: true,
    Workflow: true,
  });
  const health = useQuery({
    queryKey: ["health"],
    queryFn: () => api<HealthResponse>("/system/health"),
    enabled: Boolean(session.data) && !session.data?.mfaEnrollmentRequired,
    refetchInterval: 30_000,
  });
  const version = useQuery({
    queryKey: ["version"],
    queryFn: () => api<VersionResponse>("/system/version"),
    enabled: Boolean(session.data) && !session.data?.mfaEnrollmentRequired,
    // SN032: notice a deploy before a stale chunk fails somewhere odd.
    refetchInterval: 5 * 60_000,
  });
  const loadedRevision = useRef<string | null>(null);
  if (version.data?.revision && loadedRevision.current === null)
    loadedRevision.current = version.data.revision;
  const updated = isNewDeployment(loadedRevision.current, version.data?.revision);
  const backupNotice = backupSignal(version.data?.backup);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const contentLayout = contentLayoutForPath(pathname);
  const navigate = useNavigate();
  const firstRoute = useRef(true);
  const [hasResults, setHasResults] = useState(false);
  const userId = session.data?.user.id ?? null;
  // SN025/SN033/SN059/SN075: the account's shell choices (menu order, seen cards)
  const shell = useShellPreferences();
  const draggedNav = useRef<string | null>(null);

  // MA108: the tab title follows the page heading ("Downloads · Mediarr") once the new page shows it.
  useEffect(() => {
    const main = document.getElementById("main-content");
    if (!main) return;
    let last: string | null | undefined;
    const read = () => {
      // MA107: a page with a result grid offers a second skip link straight to its first result.
      setHasResults(main.querySelector(RESULTS_LINK) !== null);
      const text = main.querySelector("h1")?.textContent?.trim() || null;
      if (text === last) return;
      last = text;
      setDocumentHeading(text);
      // SN011: a title page you opened is remembered for "Continue where you were" on Start.
      if (text && userId && isRecentDetailPath(pathname) && text !== t("notFound.title"))
        storeRecentPage(userId, { path: pathname, title: text, at: Date.now() });
    };
    read();
    // A page often arrives as a skeleton first; its heading follows with the data.
    const observer = new MutationObserver(read);
    observer.observe(main, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [pathname, Boolean(session.data), userId]);

  // MA086: after a client-side page change the new heading takes focus, so a screen reader reads the
  // new page's title. No separate live region: it would repeat the title as a second text match.
  useEffect(() => {
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    const focusAtStart = snapshotFocus(document);
    const previous = document.querySelector("#main-content h1");
    const started = performance.now();
    let frame = 0;
    const settle = () => {
      const heading = document.querySelector<HTMLElement>("#main-content h1");
      if (
        (!heading || heading === previous) &&
        performance.now() - started < ROUTE_HEADING_WAIT_MS
      ) {
        frame = requestAnimationFrame(settle);
        return;
      }
      if (!heading) return;
      if (
        shouldMoveFocusAfterNavigation(focusAtStart) &&
        shouldMoveFocusAfterNavigation(snapshotFocus(document))
      ) {
        if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
        heading.classList.add("outline-none");
        heading.focus({ preventScroll: true });
      }
    };
    frame = requestAnimationFrame(settle);
    return () => cancelAnimationFrame(frame);
  }, [pathname]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarCollapsed ? "1" : "0");
    } catch {
      /* private mode — shell preference just resets next load */
    }
  }, [sidebarCollapsed]);

  // SN082: after signing in elsewhere (SSO lands on Start) come back to where the session expired.
  const signedIn = Boolean(session.data) && !session.data?.mfaEnrollmentRequired;
  useEffect(() => {
    if (!signedIn) return;
    const target = takeReturnTo();
    const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (target && target !== here) void navigate({ href: target, replace: true });
  }, [signedIn, navigate]);

  useEffect(() => {
    if (session.data?.mfaEnrollmentRequired && pathname !== "/security") {
      void navigate({ to: "/security", replace: true });
    }
  }, [navigate, pathname, session.data?.mfaEnrollmentRequired]);

  useEffect(() => {
    setMenuOpen(false);
    const group = navigationGroups.find((group) =>
      group.items.some(({ to }) => (to === "/" ? pathname === "/" : pathname.startsWith(to)))
    );
    if (group) setExpandedGroups((current) => ({ ...current, [group.id]: true }));
    if (phone && isMobileAdminPath(pathname)) setMobileAdminOpen(true);
  }, [pathname, phone]);

  // MA058: the phone's back gesture closes the menu first.
  useSystemBackClose(menuOpen, () => setMenuOpen(false));

  useEffect(() => {
    if (!menuOpen) return;
    const menu = menuRef.current;
    if (!menu) return;
    const visibleControls = () =>
      Array.from(
        menu.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'
        )
      ).filter((element) => element.getClientRects().length > 0);
    menuCloseRef.current?.focus();
    const trapFocus = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        setPaletteOpen(true);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const controls = visibleControls();
      const first = controls[0];
      const last = controls[controls.length - 1];
      const active = document.activeElement;
      if (!menu.contains(active) || (event.shiftKey ? active === first : active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    const breakpoint = window.matchMedia("(min-width: 768px)");
    const closeOnDesktop = () => {
      if (breakpoint.matches) setMenuOpen(false);
    };
    window.addEventListener("keydown", trapFocus, true);
    breakpoint.addEventListener("change", closeOnDesktop);
    return () => {
      window.removeEventListener("keydown", trapFocus, true);
      breakpoint.removeEventListener("change", closeOnDesktop);
      const trigger = menuTriggerRef.current;
      if (trigger && trigger.getClientRects().length > 0) trigger.focus();
    };
  }, [menuOpen]);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const root = document.documentElement;
    const previous = root.style.scrollPaddingTop;
    const measure = () => {
      const height = `${Math.ceil(header.getBoundingClientRect().height)}px`;
      root.style.scrollPaddingTop = height;
      // Sticky table headers and in-page section headers (season headers, MA120) sit just under the app bar.
      root.style.setProperty("--app-header-height", height);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => {
      observer.disconnect();
      root.style.scrollPaddingTop = previous;
    };
  }, [
    Boolean(session.data),
    session.data?.mfaEnrollmentRequired,
    setupStatus.isPending,
    setupStatus.data?.setupComplete,
  ]);

  if (session.isPending || setupStatus.isPending) {
    return (
      <main className="grid min-h-dvh place-items-center text-ink-3">{t("common.loading")}</main>
    );
  }
  if (setupStatus.data && !setupStatus.data.setupComplete) return <CredentialsPage mode="setup" />;
  if (!session.data) return <CredentialsPage mode="login" />;

  // A detail page belongs to its library: /movie/<id> keeps Films highlighted.
  const navSection = pathname.startsWith("/movie/") ? "/movies" : pathname;
  const navActive = (to: string) => (to === "/" ? pathname === "/" : navSection.startsWith(to));
  const navCollapsed = sidebarCollapsed && !phone;
  // SN026: one Tab stop for the links: the current page's, else the first reachable one.
  const reachableNav = navigationGroups.flatMap((group) =>
    !group.labelKey || navCollapsed || expandedGroups[group.id] === true
      ? group.items
          .filter(
            (item) =>
              navItemVisible(
                item,
                session.data?.features,
                accountMediaTypes(session.data?.preferences?.mediaTypes),
                isAdmin
              ) && mobileAdminReachable(item.to, phone, mobileAdminOpen)
          )
          .map((item) => item.to)
      : []
  );
  const rovingNav = rovingNavTarget(reachableNav, reachableNav.find(navActive) ?? null);
  const onNavKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>("[data-nav-item]")
    ).filter((item) => item.getClientRects().length > 0);
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    const next = nextNavIndex(index, items.length, event.key);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };

  // SN025: the media types in the Library group follow the account's own order; Alt+arrows or
  // dragging moves one, and the choice is kept per account (the browser copy during Observe)
  const libraryOrder = (items: readonly NavItem[]) => orderNavItems(items, shell.prefs.navOrder);
  const saveLibraryOrder = (order: string[], focusTo: string) => {
    shell.update({ navOrder: order });
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-nav-to="${focusTo}"]`)?.focus()
    );
  };

  const navLink = ({ key, label, to }: NavItem, reorder?: readonly string[]) => {
    const active = navActive(to);
    const text = label ?? (key ? t(key) : to);
    return (
      <Link
        key={to}
        to={to}
        aria-current={active ? "page" : undefined}
        data-nav-item=""
        {...(reorder
          ? {
              "data-nav-to": to,
              draggable: true,
              onDragStart: (event: React.DragEvent<HTMLAnchorElement>) => {
                draggedNav.current = to;
                event.dataTransfer.effectAllowed = "move";
              },
              onDragOver: (event: React.DragEvent<HTMLAnchorElement>) => {
                if (draggedNav.current && draggedNav.current !== to) event.preventDefault();
              },
              onDrop: (event: React.DragEvent<HTMLAnchorElement>) => {
                event.preventDefault();
                const dragged = draggedNav.current;
                draggedNav.current = null;
                if (dragged && dragged !== to)
                  saveLibraryOrder(dropNavItem(reorder, dragged, to), dragged);
              },
              onKeyDown: (event: React.KeyboardEvent<HTMLAnchorElement>) => {
                if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                event.preventDefault();
                event.stopPropagation();
                saveLibraryOrder(moveNavItem(reorder, to, event.key === "ArrowUp" ? -1 : 1), to);
              },
            }
          : {})}
        tabIndex={to === rovingNav ? undefined : -1}
        aria-label={navCollapsed ? text : undefined}
        title={navCollapsed ? text : undefined}
        onClick={() => {
          setMenuOpen(false);
          // MA068: tapping the page you are on brings you back to its top, as in native apps.
          if (pathname === to)
            window.scrollTo({
              top: 0,
              behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
                ? "auto"
                : "smooth",
            });
        }}
        className={`flex min-h-11 items-center rounded-control border-l-2 py-1.5 text-meta transition-colors md:min-h-8 ${navCollapsed ? "justify-center px-1 md:gap-0" : "gap-2 px-2"} ${active ? "border-accent bg-accent-muted font-medium text-ink [&>.material-symbols-outlined]:text-accent" : "border-transparent text-ink-2 hover:bg-interactive hover:text-ink"}`}
      >
        <UiIcon name={NAV_ICONS[to] ?? "dashboard"} />
        <span className={navCollapsed ? "md:sr-only" : undefined}>{text}</span>
      </Link>
    );
  };

  return (
    <div className="min-h-dvh md:flex">
      {/* keyboard users jump past the navigation straight to the page (TODO 331) */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-[60] focus:rounded-control focus:bg-shell focus:px-3 focus:py-2 focus:text-ui focus:text-ink focus:shadow"
      >
        {t("nav.skipToContent")}
      </a>
      {hasResults && (
        <a
          href="#main-content"
          onClick={(event) => {
            const first = document.querySelector<HTMLElement>(`#main-content ${RESULTS_LINK}`);
            if (!first) return;
            event.preventDefault();
            first.focus();
          }}
          className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-[60] focus:rounded-control focus:bg-shell focus:px-3 focus:py-2 focus:text-ui focus:text-ink focus:shadow"
        >
          {t("nav.skipToResults")}
        </a>
      )}
      <aside
        ref={menuRef}
        id="primary-navigation"
        className={`${menuOpen ? "flex" : "hidden"} fixed inset-0 z-50 h-dvh flex-col border-b border-rule bg-shell transition-[width] duration-150 motion-reduce:transition-none md:sticky md:inset-auto md:z-auto md:top-0 md:flex md:h-dvh md:shrink-0 md:self-start md:border-b-0 md:border-r ${navCollapsed ? "md:w-16" : "md:w-56"}`}
      >
        {menuOpen && !session.data.mfaEnrollmentRequired && (
          <div className="md:hidden">
            <RuntimeModeBanner />
          </div>
        )}
        <div
          className={`relative shrink-0 border-b border-rule ${navCollapsed ? "p-3 md:px-2" : "p-4 md:px-3 md:py-3"}`}
        >
          <button
            type="button"
            ref={menuCloseRef}
            aria-label={t("shell.nav.close")}
            onClick={() => setMenuOpen(false)}
            className="absolute right-2 top-1 flex h-11 w-11 items-center justify-center md:hidden"
          >
            <UiIcon name="close" />
          </button>
          <Tooltip content={navCollapsed ? t("shell.brand") : undefined}>
            <Link
              to="/"
              aria-label={navCollapsed ? t("shell.brand") : undefined}
              onClick={() => setMenuOpen(false)}
              className={`flex items-center gap-2 text-title font-semibold ${navCollapsed ? "md:justify-center" : ""}`}
            >
              <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-accent" />
              <span className={navCollapsed ? "md:sr-only" : undefined}>
                {t("appShell.mediarrCore")}
              </span>
            </Link>
          </Tooltip>
          <p
            className={`mt-1 truncate text-label uppercase tracking-label text-ink-3 ${navCollapsed ? "md:hidden" : ""}`}
          >
            {/* AU-I05: an unset release version ("0.0.0-dev") says nothing; the build revision identifies the build */}
            {version.data
              ? /^0\.0\.0/.test(version.data.version)
                ? t("shell.buildRevision", { revision: version.data.revision.slice(0, 7) })
                : `v${version.data.version} · ${version.data.revision.slice(0, 7)}`
              : t("shell.tagline")}
          </p>
        </div>
        {/* SN122: on the phone the menu starts with search — what you look for is often not a page */}
        <div className="shrink-0 px-3 pt-3 md:hidden">
          <Button
            variant="secondary"
            aria-haspopup="dialog"
            className="w-full justify-start text-ink-3"
            onClick={() => {
              setMenuOpen(false);
              setPaletteOpen(true);
            }}
          >
            <UiIcon name="search" />
            <span>{t("shell.menuSearch")}</span>
          </Button>
        </div>
        <div
          onKeyDown={onNavKeyDown}
          className={`min-h-0 flex-1 overflow-y-auto py-2 ${navCollapsed ? "space-y-1 px-1.5" : "space-y-2 px-2"}`}
        >
          {navigationGroups.map((fullGroup) => {
            const visibleItems = fullGroup.items.filter((item) =>
              navItemVisible(
                item,
                session.data?.features,
                accountMediaTypes(session.data?.preferences?.mediaTypes),
                isAdmin
              )
            );
            const group = {
              ...fullGroup,
              items: fullGroup.id === "Library" ? libraryOrder(visibleItems) : visibleItems,
            };
            const reorder =
              fullGroup.id === "Library" && !navCollapsed
                ? group.items.map((item) => item.to)
                : undefined;
            if (group.items.length === 0) return null;
            const expanded = !group.labelKey || expandedGroups[group.id] === true;
            const active = group.items.some(({ to }) =>
              to === "/" ? pathname === "/" : pathname.startsWith(to)
            );
            const regionId = `navigation-${group.id.toLowerCase()}`;
            const hiddenProblems = expanded
              ? 0
              : navGroupProblems(group.id, {
                  health:
                    health.isError ||
                    (health.data !== undefined && health.data.status !== "healthy"),
                  backup:
                    session.data?.user.role === "admin" &&
                    backupNotice !== null &&
                    backupNotice !== undefined,
                });
            return (
              <div
                key={group.id}
                className={navCollapsed && group.labelKey ? "border-t border-rule pt-1" : undefined}
                {...(navCollapsed && group.labelKey
                  ? {
                      onMouseEnter: (event: React.MouseEvent<HTMLDivElement>) => {
                        window.clearTimeout(navFlyoutClose.current);
                        if (navFlyout?.groupId === group.id) return;
                        const box = event.currentTarget.getBoundingClientRect();
                        setNavFlyout({
                          groupId: group.id,
                          ...navFlyoutPosition(box, group.items.length, window.innerHeight),
                        });
                      },
                      // a short grace period lets the pointer cross the gap between icon and flyout
                      onMouseLeave: () => {
                        window.clearTimeout(navFlyoutClose.current);
                        navFlyoutClose.current = window.setTimeout(() => setNavFlyout(null), 200);
                      },
                      onFocus: (event: React.FocusEvent<HTMLDivElement>) => {
                        if (!event.target.matches(":focus-visible")) return;
                        const box = event.currentTarget.getBoundingClientRect();
                        setNavFlyout({
                          groupId: group.id,
                          ...navFlyoutPosition(box, group.items.length, window.innerHeight),
                        });
                      },
                      onBlur: (event: React.FocusEvent<HTMLDivElement>) => {
                        if (
                          event.relatedTarget instanceof Node &&
                          event.currentTarget.contains(event.relatedTarget)
                        )
                          return;
                        setNavFlyout(null);
                      },
                    }
                  : {})}
              >
                {group.labelKey && !navCollapsed && (
                  <button
                    type="button"
                    data-nav-item=""
                    aria-expanded={expanded}
                    aria-controls={regionId}
                    onClick={() =>
                      setExpandedGroups((current) => ({ ...current, [group.id]: !expanded }))
                    }
                    className={`flex min-h-11 w-full items-center justify-between gap-2 px-2 text-left text-meta font-semibold md:min-h-7 ${active ? "text-accent" : "text-ink-3 hover:text-ink"}`}
                  >
                    <span>{t(group.labelKey)}</span>
                    {/* SN027: collapsing a group never hides a problem under it */}
                    {hiddenProblems > 0 && (
                      <span className="ml-auto inline-flex items-center gap-1 font-medium text-warning">
                        <UiIcon name="warning" className="text-meta" />
                        {t(
                          hiddenProblems === 1
                            ? "shell.nav.groupProblem"
                            : "shell.nav.groupProblems",
                          { count: hiddenProblems }
                        )}
                      </span>
                    )}
                    <UiIcon name={expanded ? "expand_less" : "expand_more"} />
                  </button>
                )}
                <nav
                  id={regionId}
                  hidden={!navCollapsed && !expanded}
                  className="space-y-0.5"
                  aria-label={t(group.ariaKey)}
                  aria-describedby={reorder ? "navigation-library-order" : undefined}
                >
                  {(() => {
                    const filtered = group.items.filter((item) => !phone || !isMobileAdminPath(item.to));
                    const isPrimaryLibrary = (to: string) => to === "/movies" || to === "/series" || to === "/collections";
                    if (group.id === "Library" && !navCollapsed && filtered.length > 4) {
                      const primary = filtered.filter((item) => isPrimaryLibrary(item.to));
                      const secondary = filtered.filter((item) => !isPrimaryLibrary(item.to));
                      if (primary.length > 0 && secondary.length > 0) {
                        const secondaryActive = secondary.some((item) => navActive(item.to));
                        return (
                          <>
                            {primary.map((item) => navLink(item, reorder))}
                            <details open={secondaryActive || undefined} className="group/more pt-0.5">
                              <summary
                                data-nav-item=""
                                className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-control px-2 text-meta text-ink-3 outline-none hover:bg-interactive hover:text-ink focus-visible:ring-2 focus-visible:ring-accent md:min-h-7"
                              >
                                <span>{t("ux.nav.moreMedia")}</span>
                                <UiIcon
                                  name="expand_more"
                                  className="text-meta transition-transform group-open/more:rotate-180 motion-reduce:transition-none"
                                />
                              </summary>
                              <div className="space-y-0.5 pt-0.5">
                                {secondary.map((item) => navLink(item, reorder))}
                              </div>
                            </details>
                          </>
                        );
                      }
                    }
                    return filtered.map((item) => navLink(item, reorder));
                  })()}
                  {phone &&
                    group.id === "Configuration" &&
                    group.items.some((item) => isMobileAdminPath(item.to)) && (
                      <details
                        open={mobileAdminOpen}
                        onToggle={(event) => setMobileAdminOpen(event.currentTarget.open)}
                      >
                        <summary
                          data-nav-item=""
                          className="min-h-11 cursor-pointer rounded-control px-2 py-2 text-meta font-medium text-ink-2 outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <span className="block">{t("mobileAdmin.tools")}</span>
                          <span
                            id="mobile-admin-screen-hint"
                            className="block text-label font-normal text-ink-3"
                          >
                            {t("mobileAdmin.largerScreen")}
                          </span>
                        </summary>
                        <div
                          aria-describedby="mobile-admin-screen-hint"
                          className="space-y-0.5 pl-2"
                        >
                          {group.items
                            .filter((item) => isMobileAdminPath(item.to))
                            .map((item) => navLink(item))}
                        </div>
                      </details>
                    )}
                  {reorder && (
                    <p id="navigation-library-order" className="sr-only">
                      {t("shell.nav.orderHint")}
                    </p>
                  )}
                  {reorder && shell.prefs.navOrder && shell.prefs.navOrder.length > 0 && (
                    <Button variant="ghost" onClick={() => shell.update({ navOrder: [] })}>
                      {t("shell.nav.orderReset")}
                    </Button>
                  )}
                </nav>
                {navCollapsed && group.labelKey && navFlyout?.groupId === group.id && (
                  // Repeats the icon links for pointer users with their labels; the icons keep their own
                  // names, so the flyout stays out of the accessibility tree and the Tab order.
                  <div
                    aria-hidden="true"
                    style={{ top: navFlyout.top, left: navFlyout.left }}
                    className="fixed z-50 hidden max-h-[calc(100dvh-1rem)] w-56 overflow-y-auto rounded-panel bg-overlay p-1.5 shadow-e3 md:block"
                  >
                    <p className="px-2 pb-1 pt-0.5 text-meta font-semibold text-ink-3">
                      {t(group.labelKey)}
                    </p>
                    {group.items.map(({ key, label, to }) => (
                      <Link
                        key={to}
                        to={to}
                        tabIndex={-1}
                        onClick={() => setNavFlyout(null)}
                        className={`flex min-h-8 items-center gap-2 rounded-control px-2 py-1.5 text-meta ${navActive(to) ? "bg-accent-muted font-medium text-ink" : "text-ink-2 hover:bg-interactive hover:text-ink"}`}
                      >
                        <UiIcon name={NAV_ICONS[to] ?? "dashboard"} />
                        <span>{label ?? (key ? t(key) : to)}</span>
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div
          className={`shrink-0 border-t border-rule bg-deep/40 ${navCollapsed ? "px-2 py-2" : "space-y-2.5 px-3 py-3"}`}
        >
          {navCollapsed ? (
            <div className="hidden flex-col items-center gap-1 md:flex">
              <Tooltip content={t("shell.account", { username: session.data.user.username })}>
                <Link
                  to="/security"
                  aria-label={t("shell.account", { username: session.data.user.username })}
                  className="flex h-8 w-8 items-center justify-center rounded-control text-ink-2 hover:bg-interactive hover:text-ink"
                >
                  <Avatar name={session.data.user.username} />
                </Link>
              </Tooltip>
              <Tooltip content={t("auth.logout")}>
                <button
                  type="button"
                  aria-label={t("auth.logout")}
                  disabled={logout.isPending}
                  onClick={() => logout.mutate()}
                  className="flex h-8 w-8 items-center justify-center rounded-control text-ink-3 hover:bg-interactive hover:text-ink disabled:opacity-50"
                >
                  <UiIcon name="logout" />
                </button>
              </Tooltip>
            </div>
          ) : (
            <>
              {/* SN028: live transfers on every page; the line disappears when nothing runs */}
              <SidebarThroughput collapsed={navCollapsed} onNavigate={() => setMenuOpen(false)} />
              <div className="flex items-center justify-between gap-2">
                <Link
                  to="/security"
                  onClick={() => setMenuOpen(false)}
                  aria-label={t("shell.account", { username: session.data.user.username })}
                  className="flex min-h-11 min-w-0 items-center gap-2 rounded-control text-meta font-medium text-ink hover:text-accent md:min-h-6"
                >
                  <Avatar name={session.data.user.username} />
                  <span className="truncate">{session.data.user.username}</span>
                </Link>
                <span className="rounded-control border border-rule bg-raised px-1.5 py-0.5 text-label uppercase tracking-label text-ink-3">
                  {session.data.user.role}
                </span>
              </div>
              {/* AU-B05: preferences sit behind one disclosure; on a phone they took over half the menu */}
              <details className="group/prefs border-t border-rule/60 pt-1 text-meta text-ink-3">
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 hover:text-ink md:min-h-7">
                  <span>{t("shell.preferences")}</span>
                  <UiIcon
                    name="expand_more"
                    className="transition-transform group-open/prefs:rotate-180 motion-reduce:transition-none"
                  />
                </summary>
                <div className="grid gap-1 pb-1">
                  <div
                    role="group"
                    aria-label={t("shell.density")}
                    className="hidden gap-0.5 rounded-control border border-rule bg-canvas p-0.5 text-label uppercase tracking-label md:flex"
                  >
                    {UI_DENSITIES.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={uiDensity === mode}
                        onClick={() => setUiDensity(mode)}
                        className={`flex-1 rounded-control px-1 py-1 ${uiDensity === mode ? "bg-interactive font-medium text-ink shadow-e1" : "text-ink-3 hover:text-ink"}`}
                      >
                        {t(`shell.density.${mode}`)}
                      </button>
                    ))}
                  </div>

                  <label className="flex items-center justify-between gap-1.5">
                    <span>
                      {t("shell.language")}
                      <span className="block text-meta text-ink-3">{t("shell.reloadHint")}</span>
                    </span>
                    <select
                      value={readUiLocale()}
                      onChange={(event) => {
                        if (!setUiLocale(event.target.value as "en" | "nl")) {
                          event.currentTarget.value = readUiLocale();
                          toast({ title: t("shell.preferenceSaveFailed"), tone: "danger" });
                        }
                      }}
                      className="min-h-11 min-w-0 rounded-control border border-rule bg-canvas px-1.5 text-meta text-ink-2 md:min-h-6"
                    >
                      {UI_LOCALES.map((locale) => (
                        <option key={locale.id} value={locale.id} lang={locale.id}>
                          {locale.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {/* SN095: an administrator can view menus and buttons as another role */}
                  <ViewAsRoleChooser />
                  {/* VI099: true black for OLED phones; only the dark appearance changes */}
                  <NightThemeChoice />
                  <PeriodicOverviewPreference />
                  {/* SN075: the short tour can be asked for again */}
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setMenuOpen(false);
                      window.dispatchEvent(new Event(TOUR_REQUEST_EVENT));
                    }}
                  >
                    {t("tour.again")}
                  </Button>
                  {/* MA022: lighter pages on a slow or metered connection; auto follows the browser */}
                  <label className="flex items-center justify-between gap-1.5">
                    <span>
                      {t("shell.dataSaver")}
                      <span className="block text-meta text-ink-3">{t("shell.reloadHint")}</span>
                    </span>
                    <SelectInput
                      value={readDataSaverChoice()}
                      onChange={(event) => {
                        if (!setDataSaverChoice(event.target.value as DataSaverChoice)) {
                          event.currentTarget.value = readDataSaverChoice();
                          toast({ title: t("shell.preferenceSaveFailed"), tone: "danger" });
                        }
                      }}
                      className="min-h-11 w-auto min-w-0 px-1.5 text-meta text-ink-2 md:min-h-6"
                    >
                      {DATA_SAVER_CHOICES.map((choice) => (
                        <option key={choice} value={choice}>
                          {t(`shell.dataSaver.${choice}`)}
                        </option>
                      ))}
                    </SelectInput>
                  </label>
                </div>
              </details>
              <div className="text-meta text-ink-3">
                <div className="flex items-center justify-between gap-2">
                  <Link
                    to="/security/sso"
                    onClick={() => setMenuOpen(false)}
                    className="flex min-h-11 min-w-0 items-center truncate hover:text-ink md:min-h-6"
                  >
                    {t("shell.sso")}
                  </Link>
                  <button
                    type="button"
                    disabled={logout.isPending}
                    onClick={() => logout.mutate()}
                    className="min-h-11 shrink-0 hover:text-ink md:min-h-6"
                  >
                    {t("auth.logout")}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <div
          ref={headerRef}
          data-shell-chrome=""
          className="app-topbar frosted sticky top-0 z-40 bg-shell/75 [--frost:blur(16px)_saturate(1.5)]"
        >
          {!session.data.mfaEnrollmentRequired && <RuntimeModeBanner />}
          {!session.data.mfaEnrollmentRequired && <HeldBackCounter />}
          {updated && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-center gap-2 border-b border-info/40 bg-info/10 px-4 py-1.5 text-meta text-ink"
            >
              <span>{t("shell.updated")}</span>
              <Button variant="secondary" onClick={() => window.location.reload()}>
                {t("shell.updated.reload")}
              </Button>
            </div>
          )}
          <header className="flex h-14 items-center gap-2 border-b border-rule bg-shell/95 px-3 md:h-12 md:px-4">
            <button
              type="button"
              ref={menuTriggerRef}
              aria-controls="primary-navigation"
              aria-expanded={menuOpen}
              aria-label={t("nav.menu")}
              onClick={() => setMenuOpen((v) => !v)}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-control hover:bg-interactive md:hidden"
            >
              <UiIcon name={menuOpen ? "close" : "menu"} />
            </button>
            <button
              type="button"
              aria-label={navCollapsed ? t("shell.nav.expand") : t("shell.nav.collapse")}
              aria-expanded={!navCollapsed}
              onClick={() => setSidebarCollapsed((current) => !current)}
              className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-control text-ink-3 hover:bg-interactive hover:text-ink md:flex"
            >
              <UiIcon
                name={navCollapsed ? "keyboard_double_arrow_right" : "keyboard_double_arrow_left"}
              />
            </button>
            <button
              type="button"
              data-tour="search"
              aria-label={t("palette.title")}
              aria-haspopup="dialog"
              onClick={() => setPaletteOpen(true)}
              className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-control border border-rule bg-canvas px-2.5 text-left text-meta text-ink-3 hover:border-rule-strong hover:text-ink-2 md:min-h-8 md:max-w-2xl"
            >
              <UiIcon name="search" />
              <span className="truncate">{t("palette.placeholder")}</span>
              <kbd className="ml-auto hidden shrink-0 rounded-control border border-rule bg-raised px-1.5 py-0.5 text-meta text-ink-3 sm:inline">
                {t("appShell.ctrlK")}
              </kbd>
            </button>
            {!session.data.mfaEnrollmentRequired && (
              <Link
                to="/system"
                data-tour="mode"
                className={`hidden items-center gap-1.5 rounded-control border border-rule bg-raised/60 px-2.5 py-1 text-meta hover:border-rule-strong xl:flex ${health.isError ? "text-warning" : health.data?.status === "healthy" ? "text-success" : "text-ink-2"}`}
              >
                <span aria-hidden="true">●</span>
                {health.isError
                  ? t("shell.health.unavailable")
                  : health.data?.status
                    ? statusLabel(health.data.status)
                    : t("shell.health.checking")}
              </Link>
            )}
            {/* SN092: quiet hours of the notification rules, said in words where the bar reports status */}
            {!session.data.mfaEnrollmentRequired && <QuietHoursChip />}
            {!session.data.mfaEnrollmentRequired &&
              session.data.user.role === "admin" &&
              backupNotice && (
                // ST105: a backup that went quiet or failed its drill is said in words, with the way there.
                <Link
                  to="/system"
                  hash="backup-restore"
                  aria-label={`${backupNotice.label}. ${backupNotice.detail}`}
                  className="flex h-11 shrink-0 items-center gap-1 rounded-control border border-warning/50 px-2 text-meta text-warning hover:bg-interactive md:h-8"
                >
                  <UiIcon name="backup" />
                  <span className="hidden sm:inline">{backupNotice.label}</span>
                </Link>
              )}
            {!session.data.mfaEnrollmentRequired &&
              (health.isError || (health.data && health.data.status !== "healthy")) && (
                <Link
                  to="/system"
                  hash="health"
                  aria-label={
                    health.isError
                      ? t("shell.health.unavailable")
                      : statusLabel(health.data!.status)
                  }
                  className="flex h-11 shrink-0 items-center gap-1 rounded-control border border-warning/50 px-2 text-meta text-warning hover:bg-interactive md:h-8 xl:hidden"
                >
                  <UiIcon name="warning" />
                  <span className="hidden sm:inline">{t("shell.health.problem")}</span>
                </Link>
              )}
            <Link
              to="/settings"
              aria-label={t("settings.title")}
              className="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-control text-ink-2 hover:bg-interactive hover:text-ink md:h-8 md:w-8"
            >
              <UiIcon name="settings" />
            </Link>
          </header>
          <StepUpStatus />
          <ConnectionNotice />
          <SessionExpiryNotice />
          <ViewAsRoleBar />
        </div>
        <main
          id="main-content"
          tabIndex={-1}
          className="app-content min-w-0 outline-none"
          data-content-layout={contentLayout}
        >
          <SettingsContext />
          <ReadOnlyRoleNote />
          <ExpiryDraftOffer />
          <ObserveIntentOffer />
          <StrongSignInOffer>{children}</StrongSignInOffer>
        </main>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} seed={paletteSeed} />
      <DirtyFormNavigationGuard
        enabled={session.isSuccess && session.data?.user.role === "admin"}
      />
      <ConfirmHost />
      <ToastHost />
      <AppNotices />
      {/* MA037: while Start shows, Downloads and Wanted load in an idle moment */}
      {pathname === "/" && session.isSuccess && session.data ? <IdlePrefetch /> : null}
      <ReleaseFileDrop />
      <BackgroundJobWatcher />
      <RouteLoadingBar />
      <KeyboardShortcuts onPalette={openPalette} />
      {!session.data.mfaEnrollmentRequired && <ShellIntro revision={version.data?.revision} />}
    </div>
  );
}

const NAV_ICONS: Record<string, string> = {
  "/release-lab": "science",
  "/": "dashboard",
  "/movies": "movie",
  "/series": "tv",
  "/collections": "collections_bookmark",
  "/music": "music_note",
  "/games": "sports_esports",
  "/books": "menu_book",
  "/audiobooks": "headphones",
  "/comics": "auto_stories",
  "/podcasts": "podcasts",
  "/periodicals": "newspaper",
  "/creators": "video_library",
  "/explorer": "search",
  "/subtitles": "subtitles",
  "/calendar": "calendar_month",
  "/wanted": "playlist_add_check",
  "/activity": "monitoring",
  "/downloads": "download",
  "/recovery": "restore",
  "/restore-rebuild": "restore_page",
  "/workbench": "account_tree",
  "/onboarding": "checklist",
  "/settings": "settings",
  "/indexers": "radar",
  "/import-lists": "playlist_add",
  "/integrations": "hub",
  "/storage": "storage",
  "/studio": "tune",
  "/policy": "policy",
  "/system": "dns",
  "/operations": "terminal",
  "/security": "shield",
  "/migration": "sync_alt",
  "/shadow": "compare_arrows",
  "/extensions": "extension",
};
