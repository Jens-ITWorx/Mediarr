# Mediarr production image (single container: API + web + workers).
# better-sqlite3 compiles from source, so the build stage carries the toolchain and the runtime
# stage receives ready-built modules via `pnpm deploy`. tsx is the production runner for now —
# an esbuild bundle is an M16 optimization (ADR 0001).

FROM node:24.22.3-trixie@sha256:6e5d4c38403930b420404f190be8563396dca2bd156a6cb4722707b0efcf6fc1 AS node-distribution

FROM ubuntu:24.04@sha256:73b999393d07f2bf65a40373778a44dc9a6d54ad7718d29247d8ff9413c4d6a8 AS ubuntu-snapshot
COPY --from=node-distribution /usr/local/bin/node /usr/local/bin/node
COPY --from=node-distribution /usr/local/LICENSE /usr/share/doc/mediarr-node/LICENSE
# Bootstrap HTTPS with the pinned image's CA bundle; APT still verifies Ubuntu signatures.
COPY --from=node-distribution /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
# Both stages use the same verified indexes. Only the pinned snapshot can supply metadata.
ARG UBUNTU_SNAPSHOT=20261115T000000Z
RUN rm -f /etc/apt/sources.list.d/ubuntu.sources \
  && printf '%s\t%s\n' \
    'https://archive.ubuntu.com/ubuntu/' 'priority:1 type:deb' \
    'https://security.ubuntu.com/ubuntu/' 'priority:2 type:deb' \
    "https://snapshot.ubuntu.com/ubuntu/${UBUNTU_SNAPSHOT}/" 'priority:3' \
    > /etc/apt/mediarr-mirrors.list \
  && printf '%s\n' \
    'deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] mirror+file:/etc/apt/mediarr-mirrors.list noble main universe' \
    'deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] mirror+file:/etc/apt/mediarr-mirrors.list noble-updates main universe' \
    'deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] mirror+file:/etc/apt/mediarr-mirrors.list noble-security main universe' \
    > /etc/apt/sources.list \
  && attempt=1 \
  && until apt-get -o Acquire::Retries=3 -o Acquire::https::Timeout=25 \
      -o Acquire::GzipIndexes=true -o Acquire::Languages=none \
      -o APT::Update::Error-Mode=any -o Acquire::Check-Valid-Until=false update; do \
    if [ "$attempt" -ge 3 ]; then exit 1; fi; \
    sleep "$((attempt * 10))"; \
    attempt="$((attempt + 1))"; \
  done

FROM ubuntu-snapshot AS build
# Copy only the verified upstream Node headers, never Debian shared libraries or addons.
COPY --from=node-distribution /usr/local/include/node /usr/local/include/node
RUN apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
    python3=3.12.3-0ubuntu2.1 \
    make=4.3-4.1build2 \
    g++=4:13.2.0-7ubuntu1 \
    curl=8.5.0-2ubuntu10.16 \
    ca-certificates=20260816ubuntu0.24.04.2 \
    libogg0 \
  && rm -rf /var/lib/apt/lists/*
COPY scripts/install-pnpm.sh /tmp/install-pnpm.sh
RUN bash /tmp/install-pnpm.sh && rm /tmp/install-pnpm.sh
COPY scripts/install-reviewed-flac.sh /tmp/install-reviewed-flac.sh
RUN bash /tmp/install-reviewed-flac.sh && rm /tmp/install-reviewed-flac.sh
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY scripts/native-node-headers.mjs /tmp/native-node-headers.mjs
RUN native_headers="$(node /tmp/native-node-headers.mjs --required)" \
  && npm_config_nodedir="$native_headers" npm_package_config_node_gyp_nodedir="$native_headers" pnpm install --frozen-lockfile
# The web build script runs the bundle budget after `vite build`; it reads only apps/web/dist.
COPY scripts/verify-web-bundle-budget.mjs ./scripts/verify-web-bundle-budget.mjs
COPY scripts/generate-pwa-assets.mjs ./scripts/generate-pwa-assets.mjs
RUN pnpm --filter @mediarr/web run build
RUN pnpm --filter @mediarr/server deploy --prod --legacy /out
COPY scripts/install-yt-dlp.sh /tmp/install-yt-dlp.sh
RUN bash /tmp/install-yt-dlp.sh && rm /tmp/install-yt-dlp.sh

FROM ubuntu-snapshot AS runtime
# Audio probing/conversion and Creator extraction execute in this stage, not in the build stage.
# The reviewed Xiph pair remains private under /opt.
RUN apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
    python3=3.12.3-0ubuntu2.1 \
    ffmpeg=7:6.1.1-3ubuntu5 \
    libxml2=2.9.14+dfsg-1.3ubuntu3.10 \
    tesseract-ocr=5.3.4-1build5 \
    tesseract-ocr-eng=1:4.1.0-2 \
    tesseract-ocr-osd=1:4.1.0-2 \
    tesseract-ocr-nld=1:4.1.0-2 \
    tesseract-ocr-deu=1:4.1.0-2 \
    tesseract-ocr-fra=1:4.1.0-2 \
    tesseract-ocr-spa=1:4.1.0-2 \
    ca-certificates=20260816ubuntu0.24.04.2 \
    libatomic1 libstdc++6 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /out /app
COPY --from=build /app/apps/web/dist /web/dist
# Maps/analysis manifests are build-time diagnostics, not unauthenticated runtime assets.
RUN find /web/dist -type f -name '*.map' -delete && rm -rf /web/dist/.vite
COPY --from=build /opt/mediarr-extractor /opt/mediarr-extractor
COPY --from=build /opt/mediarr-flac /opt/mediarr-flac
COPY --from=build /opt/mediarr-flac/usr/share/doc/flac/copyright /usr/share/doc/flac/copyright
COPY docker/flac.sh /usr/local/bin/flac
COPY docker/flac.sh /usr/local/bin/metaflac
COPY docker/yt-dlp.sh /usr/local/bin/yt-dlp
COPY docker/licenses /usr/share/doc/mediarr-runtime-tools
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod 0555 /entrypoint.sh /usr/local/bin/yt-dlp /usr/local/bin/flac /usr/local/bin/metaflac \
  && ffmpeg -version >/dev/null \
  && ffprobe -version >/dev/null \
  && test "$(flac --version)" = "flac 1.4.2" \
  && test "$(metaflac --version)" = "metaflac 1.4.2" \
  && test -s /usr/share/doc/flac/copyright \
  && test -s /usr/share/common-licenses/GPL-2 \
  && test "$(yt-dlp --version)" = "2026.08.19" \
  && tesseract --version 2>&1 | head -n 1 | grep -qx 'tesseract 5.3.4' \
  && for lang in eng nld deu fra spa; do tesseract --list-langs 2>/dev/null | grep -qx "$lang" || exit 1; done \
  && dpkg-query -W > /app/runtime-packages.tsv \
  && dpkg-query -W -f='${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n' > /app/runtime-sources.tsv

# Image-level hardening (§18). Each of these removes a capability the running application never
# needs, so a bug in Mediarr — or in a dependency — has less to work with:
#  - the application code and the built web assets are owned by root and NOT writable by the runtime
#    user, so a compromised process cannot rewrite the code that will run after the next restart;
#  - every setuid/setgid bit in the image is stripped. Nothing in the runtime path relies on one
#    (the entrypoint drops privileges with setpriv while it is still root), so leaving `su`,
#    `mount` and friends setuid only leaves escalation primitives lying around;
#  - the Node package manager is removed: application startup never installs dependencies.
# Touch only files/directories that need a permission change. An unconditional recursive chmod
# copies already-correct dependency files into a new overlay layer and makes image builds costly.
# Permission failures fail the build; a partially hardened image must not silently pass.
RUN find /app /web/dist \( -type f -o -type d \) -perm /022 -exec chmod go-w {} + \
  && find / -xdev -perm /6000 -type f -exec chmod a-s {} +
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# OCI image metadata — source/version are build args so the canonical endpoints and version
# come from release.config.json / CI, never hardcoded per-registry. (scripts/build-image.sh)
ARG MEDIARR_VERSION=0.0.0-dev
ARG MEDIARR_SOURCE=https://github.com/Jens-ITWorx/Mediarr
ARG MEDIARR_WEB_URL=https://github.com/Jens-ITWorx/Mediarr
ARG MEDIARR_REVISION=unknown
ARG MEDIARR_SOURCE_TREE=unknown
# Managed image identity is independent of the application's semantic version.
ARG MEDIARR_IMAGE_VERSION=${MEDIARR_VERSION}
ARG MEDIARR_BUILD_DATE
LABEL org.opencontainers.image.title="Mediarr" \
      org.opencontainers.image.description="Unified media automation server (replaces Sonarr/Radarr/Prowlarr/… behind Seerr, Tdarr and your media server)" \
      org.opencontainers.image.vendor="ITWorx" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="${MEDIARR_SOURCE}" \
      org.opencontainers.image.url="${MEDIARR_WEB_URL}" \
      org.opencontainers.image.version="${MEDIARR_IMAGE_VERSION}" \
      org.opencontainers.image.revision="${MEDIARR_REVISION}" \
      org.opencontainers.image.source-tree="${MEDIARR_SOURCE_TREE}" \
      org.opencontainers.image.created="${MEDIARR_BUILD_DATE}" \
      io.itworx.mediarr.app-version="${MEDIARR_VERSION}"
# Deployment provenance (P0A): the exact commit and build instant are baked INTO the image so the
# running process can report them (`GET /api/v1/system/version`) and an operator can compare the
# live container with `origin/master` without trusting the deploy pipeline's bookkeeping.
# Managed builds use the controller's verified build instant in both OCI labels and runtime metadata.
# A direct developer build without that argument retains the local build-time fallback.
RUN printf '{"revision":"%s","version":"%s","buildTime":"%s"}' \
      "${MEDIARR_REVISION}" "${MEDIARR_VERSION}" "${MEDIARR_BUILD_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}" \
      > /app/build-info.json \
  && chmod 0444 /app/build-info.json

# Unraid/Docker contract: PUID/PGID/UMASK/TZ (linuxserver-style), /config = database+secrets
# (sensitive at rest — ADR 0003), /data = common downloads+media parent for hardlinks.
ENV NODE_ENV=production \
    MEDIARR_ENV=production \
    MEDIARR_VERSION=${MEDIARR_VERSION} \
    MEDIARR_DATA_DIR=/config \
    MEDIARR_WEB_DIST=/web/dist     MEDIARR_BUILD_INFO=/app/build-info.json \
    MEDIARR_PORT=9494
VOLUME /config
EXPOSE 9494
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MEDIARR_PORT||9494)+'/api/v1/system/health').then(async r=>{const b=await r.json();process.exit(r.ok&&['healthy','degraded'].includes(b.status)?0:1)}).catch(()=>process.exit(1))"

WORKDIR /app
ENTRYPOINT ["/entrypoint.sh"]
# The local tsx binary directly rather than `npx`: npx is a resolver that may reach out to the
# registry, and the runtime should never be able to fetch and execute something new.
CMD ["./node_modules/.bin/tsx", "src/index.ts"]
