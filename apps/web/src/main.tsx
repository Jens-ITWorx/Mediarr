import { startPeriodicOverview } from "./lib/periodic-overview.js";
import { parseWorkbenchSearch } from "./lib/workbench-handoff.js";
import { parseAttentionSearch } from "./lib/attention-inbox.js";
import { StrictMode } from "react";
import { NotFoundPage } from "./components/NotFoundPage.js";
import { PageCrash } from "./components/PageCrash.js";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import type React from "react";
import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  redirect,
  RouterProvider,
} from "@tanstack/react-router";
import { parseMusicLibrarySearch } from "./lib/musicLibrarySearch.js";
import { parseListSearch } from "./lib/library-list.js";
import { dataSaver } from "./lib/data-saver.js";
import { applyNightTheme } from "./lib/night-theme.js";
import { startDeviceVitals } from "./lib/device-vitals.js";
import { shouldWarmRoutes, warmRoutes } from "./lib/warm-routes.js";
import { parseCalendarSearch } from "./lib/calendar.js";
import { parseActivitySearch, parseSystemSearch } from "./lib/home-signals.js";
import { parseSettingsSearch } from "./lib/settings-search.js";
import {
  parseSettingsContextSearch,
  parseRestrictionContextSearch,
} from "./lib/settings-navigation.js";
import { parseWantedSearch } from "./lib/wanted-search.js";
import { AppShell } from "./AppShell.js";
import { HomePage } from "./pages/HomePage.js";

const page = <K extends string>(loader: () => Promise<Record<K, React.ComponentType>>, name: K) =>
  lazyRouteComponent(loader, name);
const LibraryPage = page(() => import("./pages/LibraryPage.js"), "LibraryPage");
const MoviesPage = page(() => import("./pages/MoviesPage.js"), "MoviesPage");
const SeriesPage = page(() => import("./pages/SeriesPage.js"), "SeriesPage");
const CollectionsPage = page(() => import("./pages/CollectionsPage.js"), "CollectionsPage");
const CollectionDetailPage = page(
  () => import("./pages/CollectionsPage.js"),
  "CollectionDetailPage"
);
const MusicPage = page(() => import("./pages/MusicLibraryPage.js"), "MusicLibraryPage");
const GamesPage = page(() => import("./pages/GamesPage.js"), "GamesPage");
const GameDetailPage = page(() => import("./pages/GameDetailPage.js"), "GameDetailPage");
const ArtistDetailPage = page(() => import("./pages/ArtistDetailPage.js"), "ArtistDetailPage");
const ComicsPage = page(() => import("./pages/ComicsPage.js"), "ComicsPage");
const ComicDetailPage = page(() => import("./pages/ComicDetailPage.js"), "ComicDetailPage");
const PodcastsPage = page(() => import("./pages/PodcastsLibraryPage.js"), "PodcastsLibraryPage");
const PeriodicalsPage = page(() => import("./pages/PeriodicalsPage.js"), "PeriodicalsPage");
const CoursesPage = page(() => import("./pages/CoursesPage.js"), "CoursesPage");
const CourseDetailPage = page(() => import("./pages/CourseDetailPage.js"), "CourseDetailPage");
// Lazy chunk: sessions without the adult feature never load it.
const AdultPage = page(() => import("./pages/AdultPage.js"), "AdultPage");
const PeriodicalDetailPage = page(
  () => import("./pages/PeriodicalDetailPage.js"),
  "PeriodicalDetailPage"
);
const PodcastDetailPage = page(() => import("./pages/PodcastDetailPage.js"), "PodcastDetailPage");
const CreatorsPage = page(() => import("./pages/CreatorsLibraryPage.js"), "CreatorsLibraryPage");
const CreatorDetailPage = page(
  () => import("./pages/CreatorsLibraryPage.js"),
  "CreatorDetailConformPage"
);
const CreatorSubscriptionsPage = page(() => import("./pages/CreatorMediaPage.js"), "CreatorsPage");
const CreatorMediaDetailPage = page(
  () => import("./pages/CreatorMediaDetailPage.js"),
  "CreatorMediaDetailPage"
);
const AudiobooksPage = page(
  () => import("./pages/AudiobooksLibraryPage.js"),
  "AudiobooksLibraryPage"
);
const AudiobookDetailPage = page(
  () => import("./pages/AudiobookDetailPage.js"),
  "AudiobookDetailPage"
);
const PolicyInspectorPage = page(
  () => import("./pages/PolicyInspectorPage.js"),
  "PolicyInspectorPage"
);
const WorkbenchPage = page(() => import("./pages/WorkbenchPage.js"), "WorkbenchPage");
const WantedPage = page(() => import("./pages/WantedPage.js"), "WantedPage");
const BooksPage = page(() => import("./pages/BooksLibraryPage.js"), "BooksLibraryPage");
const BookSeriesPage = page(() => import("./pages/BookSeriesPage.js"), "BookSeriesPage");
const BookDetailPage = page(() => import("./pages/BookDetailPage.js"), "BookDetailPage");
const BookAuthorPage = page(() => import("./pages/BookAuthorPage.js"), "BookAuthorPage");
const RecoveryPage = page(() => import("./pages/RecoveryPage.js"), "RecoveryPage");
const VideoRecoveryPage = page(() => import("./pages/VideoRecoveryPage.js"), "VideoRecoveryPage");
const SecurityPage = page(() => import("./pages/SecurityPage.js"), "SecurityPage");
const SsoPage = page(() => import("./pages/SsoPage.js"), "SsoPage");
const ImportListsPage = page(() => import("./pages/ImportListsPage.js"), "ImportListsPage");
const OperationsPage = page(() => import("./pages/OperationsPage.js"), "OperationsPage");
const MovieDetailPage = page(() => import("./pages/DetailPage.js"), "MovieDetailPage");
const SeriesDetailPage = page(() => import("./pages/SeriesDetailPage.js"), "SeriesDetailPage");
const PersonPage = page(() => import("./pages/PersonPage.js"), "PersonPage");
const FranchisePage = page(() => import("./pages/FranchisePage.js"), "FranchisePage");
const ActivityPage = page(() => import("./pages/ActivityPage.js"), "ActivityPage");
const CalendarPage = page(() => import("./pages/CalendarPage.js"), "CalendarPage");
const DownloadsPage = page(() => import("./pages/DownloadsPage.js"), "DownloadsPage");
const IndexersPage = page(() => import("./pages/IndexersPage.js"), "IndexersPage");
const StoragePage = page(() => import("./pages/StoragePage.js"), "StoragePage");
const SystemPage = page(() => import("./pages/SystemPage.js"), "SystemPage");
const IntegrationsPage = page(() => import("./pages/IntegrationsPage.js"), "IntegrationsPage");
const ExtensionsPage = page(() => import("./pages/ExtensionsPage.js"), "ExtensionsPage");
const MigrationPage = page(() => import("./pages/MigrationPage.js"), "MigrationPage");
const ShadowComparisonPage = page(
  () => import("./pages/ShadowComparisonPage.js"),
  "ShadowComparisonPage"
);
const StudioPage = page(() => import("./pages/StudioPage.js"), "StudioPage");
const SubtitlesPage = page(() => import("./pages/SubtitlesPage.js"), "SubtitlesPage");
const ExplorerPage = page(() => import("./pages/ExplorerPage.js"), "ExplorerPage");
const ReleaseLabPage = page(() => import("./pages/ReleaseLabPage.js"), "ReleaseLabPage");
const OnboardingPage = page(() => import("./pages/OnboardingPage.js"), "OnboardingPage");
const SettingsPage = page(() => import("./pages/SettingsPage.js"), "SettingsPage");
const QualityProfilesPage = page(
  () => import("./pages/QualityProfilesPage.js"),
  "QualityProfilesPage"
);
const ReleaseRestrictionsPage = page(
  () => import("./pages/ReleaseRestrictionsPage.js"),
  "ReleaseRestrictionsPage"
);
import "./styles.css";
import { applyUiDensity, readUiDensity } from "./lib/density.js";
import { intlLocale, readUiLocale } from "./i18n/locale.js";
import { createAppQueryClient } from "./lib/query-client.js";
import { startTabSync } from "./lib/tab-sync.js";
import { loadUiCatalog } from "./i18n/messages.js";
import { isChunkLoadError, reloadOnceForChunkError } from "./lib/chunk-reload.js";
import { startKeyboardInset } from "./lib/keyboard-inset.js";
import { startAmbient } from "./lib/ambient.js";
import { startPageVisibilityFlag } from "./lib/page-visibility.js";
import { markLowPowerDevice } from "./lib/device-class.js";
import { startAppBadgeClearing } from "./lib/app-badge.js";
import { startQueryPersistence } from "./lib/query-persist.js";

const queryClient = createAppQueryClient();
startTabSync(queryClient);
applyUiDensity(readUiDensity());
// MA060: dialogs and save bars end above the on-screen keyboard instead of behind it
startKeyboardInset();
startPageVisibilityFlag();
markLowPowerDevice();
startAppBadgeClearing();
const initialDocumentLocale = intlLocale(readUiLocale());
if (document.documentElement.lang !== initialDocumentLocale)
  document.documentElement.lang = initialDocumentLocale;

const rootRoute = createRootRoute({
  component: () => (
    <AppShell>
      <Outlet />
    </AppShell>
  ),
});

const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: "/", component: HomePage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/movies",
    component: MoviesPage,
    validateSearch: parseListSearch,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/series",
    component: SeriesPage,
    validateSearch: parseListSearch,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/collections",
    component: CollectionsPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/collections/$id",
    component: CollectionDetailPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/music",
    component: MusicPage,
    validateSearch: parseMusicLibrarySearch,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/games", component: GamesPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/games/$id", component: GameDetailPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/music/artists/$id",
    component: ArtistDetailPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/comics", component: ComicsPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/comics/$id", component: ComicDetailPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/podcasts", component: PodcastsPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/periodicals",
    component: PeriodicalsPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/adult", component: AdultPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/courses", component: CoursesPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/courses/$id", component: CourseDetailPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/periodicals/$id",
    component: PeriodicalDetailPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/podcasts/$id",
    component: PodcastDetailPage,
    validateSearch: (raw: Record<string, unknown>) => ({
      ...(typeof raw.episodes === "string" &&
      ["downloaded", "wanted", "skipped", "failed", "extras"].includes(raw.episodes)
        ? { episodes: raw.episodes as "downloaded" | "wanted" | "skipped" | "failed" | "extras" }
        : {}),
      ...(typeof raw.episodeSort === "string" &&
      ["oldest", "size-asc", "size-desc"].includes(raw.episodeSort)
        ? { episodeSort: raw.episodeSort as "oldest" | "size-asc" | "size-desc" }
        : {}),
      ...(Number.isInteger(Number(raw.episodeOffset)) && Number(raw.episodeOffset) > 0
        ? { episodeOffset: Number(raw.episodeOffset) }
        : {}),
    }),
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/creators", component: CreatorsPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/creators/$id",
    component: CreatorDetailPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/creator-subscriptions",
    component: CreatorSubscriptionsPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/creator-media/$id",
    component: CreatorMediaDetailPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/library", component: LibraryPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/person",
    component: PersonPage,
    // SN047/SN110: one person's work across the library, addressed by the stored name
    validateSearch: (raw: Record<string, unknown>): { name?: string } =>
      typeof raw.name === "string" && raw.name.trim() && raw.name.length <= 200
        ? { name: raw.name }
        : {},
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/franchise",
    component: FranchisePage,
    // SN108: one franchise across media, starting from one library title
    validateSearch: (raw: Record<string, unknown>): { ref?: string } =>
      typeof raw.ref === "string" && /^[a-z-]+:[0-9a-f-]{36}$/i.test(raw.ref)
        ? { ref: raw.ref }
        : {},
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/audiobooks",
    component: AudiobooksPage,
    // OM058: a narrator link from a detail page opens the library filtered on that narrator
    validateSearch: (raw: Record<string, unknown>): { narrator?: string } =>
      typeof raw.narrator === "string" && raw.narrator.trim() && raw.narrator.length <= 200
        ? { narrator: raw.narrator }
        : {},
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/audiobooks/$id",
    component: AudiobookDetailPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/movie/$id", component: MovieDetailPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/series/$id",
    component: SeriesDetailPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/activity",
    component: ActivityPage,
    validateSearch: parseActivitySearch,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/calendar",
    component: CalendarPage,
    validateSearch: parseCalendarSearch,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/downloads", component: DownloadsPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/indexers", component: IndexersPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/storage", component: StoragePage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/integrations",
    component: IntegrationsPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/migration", component: MigrationPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/extensions", component: ExtensionsPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/shadow",
    component: ShadowComparisonPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/onboarding", component: OnboardingPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/studio", component: StudioPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/subtitles", component: SubtitlesPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/explorer", component: ExplorerPage }),
  // AU-B07: the menu called this page "Ontdekken"; an address typed from that name lands on it
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/discover",
    beforeLoad: () => {
      throw redirect({ to: "/explorer", replace: true });
    },
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/release-lab", component: ReleaseLabPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/system",
    component: SystemPage,
    validateSearch: parseSystemSearch,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/profiles",
    component: QualityProfilesPage,
    validateSearch: parseSettingsContextSearch,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/release-restrictions",
    component: ReleaseRestrictionsPage,
    validateSearch: parseRestrictionContextSearch,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: SettingsPage,
    validateSearch: parseSettingsSearch,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/policy", component: PolicyInspectorPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/workbench",
    component: WorkbenchPage,
    validateSearch: parseWorkbenchSearch,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/wanted",
    component: WantedPage,
    validateSearch: parseWantedSearch,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/books", component: BooksPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/books/series",
    component: BookSeriesPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/books/$id", component: BookDetailPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/books/authors/$id",
    component: BookAuthorPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/recovery", component: RecoveryPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/restore-rebuild",
    component: VideoRecoveryPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/security", component: SecurityPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/security/sso", component: SsoPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/import-lists",
    component: ImportListsPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/operations",
    validateSearch: parseAttentionSearch,
    component: OperationsPage,
  }),
];

const router = createRouter({
  routeTree: rootRoute.addChildren(routes),
  scrollRestoration: true,
  // MA024: a page's code chunk starts loading on hover, focus or touchstart, so tapping a poster on
  // a phone (no hover) gains the touch-to-click interval. Routes have no loaders: nothing else runs.
  // MA022: no hover preloading on a slow or metered connection
  defaultPreload: dataSaver() ? false : "intent",
  defaultPreloadDelay: 50,
  // VI090: an unknown address shows a designed page with search and the most used places
  defaultNotFoundComponent: NotFoundPage,
  defaultErrorComponent: ({ error, reset }) => {
    // A stale tab after a deploy asks for page chunks that no longer exist: reload once to pick up
    // the new build; a second failure in the same tab shows the error instead of looping.
    if (isChunkLoadError(error) && reloadOnceForChunkError()) return null;
    return <PageCrash error={error} onRetry={reset} />;
  },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

// VI099: the black night look is set before the first paint, so dark mode never flashes graphite.
applyNightTheme();
startAmbient();
// MA045: this browser measures its own LCP and interaction latency; nothing leaves the device.
try {
  startDeviceVitals();
} catch {
  /* measuring is optional */
}

// The interface catalog (Dutch is a lazy chunk) resolves before first render so no string flips.
// MA012: the last overview snapshot is restored in parallel (bounded wait) so a cold start of the
// installed app shows data at once and refreshes it in the background.
void Promise.all([loadUiCatalog(), startQueryPersistence(queryClient).catch(() => undefined)]).then(
  () => {
    startPeriodicOverview(queryClient);
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>
    );
  }
);

// Offline app shell (TODO 330). The worker never intercepts /api, so nothing is replayed offline.
// Automated browsers (acceptances) keep plain network routing.
if (import.meta.env.PROD && "serviceWorker" in navigator && !navigator.webdriver) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then(() => {
        void import("./lib/periodic-overview.js").then((module) => module.checkPeriodicOverview());
      })
      .catch(() => undefined);
    // MA038: warm Movies, Series, Downloads and Wanted so they open at once, even on a weak link
    if (!dataSaver() && shouldWarmRoutes((navigator as { connection?: unknown }).connection)) {
      const idle = (run: () => void): void => {
        if ("requestIdleCallback" in window) window.requestIdleCallback(run, { timeout: 10_000 });
        else setTimeout(run, 3_000);
      };
      idle(
        () =>
          void warmRoutes([
            () => import("./pages/MoviesPage.js"),
            () => import("./pages/SeriesPage.js"),
            () => import("./pages/DownloadsPage.js"),
            () => import("./pages/WantedPage.js"),
          ])
      );
    }
  });
}
