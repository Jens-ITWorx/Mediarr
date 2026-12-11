# PWA startup assets

VI110 uses the existing **temporary placeholder** in `apps/web/public/icon.svg` without changing its bytes, colors, geometry or branding status. Final branding is still open.

The startup canvas uses the existing dark `--color-canvas` token (`#0f1217`); the manifest theme uses `--color-shell` (`#0b0d12`). Apple bitmaps center the unchanged source icon at128CSS pixels. Maskable Android variants add safe padding around that same source. No font, remote renderer, account data, loading delay or in-app splash overlay is introduced.

## Platform contract

Chromium/Android derives its installed-app splash from manifest name, background and icons. Mediarr now supplies192px/512px PNGs and separate opaque maskable variants, retaining its SVG fallback. The manifest's existing standalone mode and start URL `/` are unchanged. See [Google's web app manifest guidance](https://web.dev/learn/pwa/web-app-manifest) and [Chromium's splash requirements](https://developer.chrome.com/docs/lighthouse/pwa/splash-screen). The old Lighthouse PWA audit is deprecated; passing it would not qualify a device.

Apple startup images are linked through `apple-touch-startup-image`, plus a180px Apple touch icon. Each bitmap has an exact CSS device width, height, DPR and orientation media query. See [Apple's archived Safari configuration reference](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/ConfiguringWebApplications/ConfiguringWebApplications.html) and [Google's PWA startup-image guidance](https://web.dev/learn/pwa/enhancements). These are configured asset matches, not claims that every current Safari build honors every link or orientation.

No catch-all startup bitmap is stretched onto unknown devices. Unmatched sizes or browsers retain the platform's own launch/snapshot/background fallback and the existing application; that fallback may be a white launch frame. Split View/multitasking windows, unlisted DPRs and future screen sizes are outside this bitmap matrix. The configured dark launch image is independent of the user's later in-app theme. Existing service-worker caching, API exclusion, authentication and route behavior are unchanged.

## Explicit configured viewport matrix

Both orientations are generated for every tuple. The source of truth is `PWA_VIEWPORTS` in `scripts/generate-pwa-assets.mjs`; `apps/web/public/pwa/startup-matrix.json` records exact asset paths, dimensions, source/token hashes and byte counts. The table identifies CSS/DPR configurations without inferring a particular device model or claiming universal device coverage.

| CSS device width × height | DPR | Portrait PNG | Landscape PNG |
|---|---:|---|---|
| 320 × 568 | 2 | 640 × 1136 | 1136 × 640 |
| 375 × 667 | 2 | 750 × 1334 | 1334 × 750 |
| 375 × 812 | 3 | 1125 × 2436 | 2436 × 1125 |
| 390 × 844 | 3 | 1170 × 2532 | 2532 × 1170 |
| 393 × 852 | 3 | 1179 × 2556 | 2556 × 1179 |
| 402 × 874 | 3 | 1206 × 2622 | 2622 × 1206 |
| 414 × 736 | 3 | 1242 × 2208 | 2208 × 1242 |
| 414 × 896 | 2 | 828 × 1792 | 1792 × 828 |
| 414 × 896 | 3 | 1242 × 2688 | 2688 × 1242 |
| 428 × 926 | 3 | 1284 × 2778 | 2778 × 1284 |
| 430 × 932 | 3 | 1290 × 2796 | 2796 × 1290 |
| 440 × 956 | 3 | 1320 × 2868 | 2868 × 1320 |
| 744 × 1133 | 2 | 1488 × 2266 | 2266 × 1488 |
| 768 × 1024 | 2 | 1536 × 2048 | 2048 × 1536 |
| 810 × 1080 | 2 | 1620 × 2160 | 2160 × 1620 |
| 820 × 1180 | 2 | 1640 × 2360 | 2360 × 1640 |
| 834 × 1112 | 2 | 1668 × 2224 | 2224 × 1668 |
| 834 × 1194 | 2 | 1668 × 2388 | 2388 × 1668 |
| 834 × 1210 | 2 | 1668 × 2420 | 2420 × 1668 |
| 1024 × 1366 | 2 | 2048 × 2732 | 2732 × 2048 |

## Regeneration and delivery check

Run `node scripts/generate-pwa-assets.mjs` after an intentional source-mark or dark-token change. Only this authoring command loads the already-installed server `@napi-rs/canvas` dependency. It creates platform PNG derivatives and their managed HTML/manifest entries; it does not alter `icon.svg`.

Run `node scripts/generate-pwa-assets.mjs --check` to validate the delivered files. The web build runs this inexpensive check automatically using only Node built-ins: matrix/links, PNG signature/IHDR dimensions, exact file hashes, source/token consistency, Android manifest coverage and a2MiB aggregate asset budget. Native image libraries are not loaded by this required check. There are45 PNGs (40 startup +4 Android +1 Apple touch), currently1,351,846 bytes in total; each launch selects its configured variant rather than a new application loading overlay.

Three focused controls cover configured dimensions/orientations, the shipped artifact contract and negative broken-link/corrupt-PNG/stale-source cases. The750×1334 portrait and1334×750 landscape PNGs were inspected locally for centered placement and contrast. These checks do not exercise an operating system's installed-app launch cache.

## Native acceptance gate

Qualification is still unperformed. On the deployed HTTPS instance, an owner must record the actual OS/browser version, CSS screen size, DPR and orientation, install/add the app to the home screen, cold-launch it, and capture its startup in portrait and landscape. Include one matching iPhone tuple, one matching iPad tuple, Android manifest/masking behavior and one unmatched-size fallback; also check a refreshed/reinstalled app after an update because platforms cache launch resources. Verify transition to normal login/app state and the existing in-app theme without attributing a server-ready or signed-in state to the static image.

Only that evidence can qualify those specific devices/builds. This local asset implementation does not establish native acceptance, production startup performance, final branding or a live release.

## Optional periodic overview refresh (MA011)

The shell preferences offer an explicit device-local opt-in, default off. It requires a secure context, an installed standalone app, the browser's real `periodicSync` implementation and granted `periodic-background-sync` permission. Unsupported, not installed, permission denied and unknown storage/worker status remain distinct. No fallback timer or server scheduler impersonates native support. The requested minimum interval is 12 hours; the browser decides whether and when to execute. See the primary [Chrome capability documentation](https://developer.chrome.com/docs/capabilities/periodic-background-sync) and [web.dev guide](https://web.dev/articles/periodic-background-sync).

The worker reads session, the monitored seven-day calendar and the first 50 active downloads, with matching current account/role/non-Adult session witnesses before and after. No mutation, retry or API interception is added. Responses have byte, row and deadline limits. The stored snapshot is at most 1 MiB and contains only display fields, without credentials, username, native client/job identifiers, raw errors, file paths or remote URLs. It is bound to account, role and an opt-in nonce; a transaction rechecks that nonce before storing. Authentication/scope refusal clears its preference and snapshot; transient failure retains the older dated snapshot with a constant failure code.

Foreground use requires a matching admitted session, no role preview, the same local day and a snapshot no older than 24 hours. Only three read-only overview queries receive stale data; normal route reads revalidate. Existing overview persistence also requires an explicit non-Adult account/role envelope and matching fresh session before hydration. Signing out, changing scope or clearing this preference removes the background record.

Local VM/protocol controls exercise the actual worker's opt-in, before/after scope refusals, transient/auth error distinction, whitelist, limits and unchanged no-intercept/no-replay policy. Native periodic execution remains unqualified: an owner must record the deployed HTTPS build, supported installed OS/browser, actual permission/tag status, a real periodic event and dated receipt, fresh-session display, opt-out and scope cleanup. Browser scheduling remains best effort; no offline authentication or execution-time guarantee is claimed.
