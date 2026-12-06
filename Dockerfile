# Debian, not Alpine: the WhatsApp library drives a Chromium that needs glibc. CI runs this image the
# way it can be deployed: read-only root with a tmpfs on /tmp, no capabilities, no new privileges.
# The base is pinned by digest, because a tag can be published again with other contents. The digest
# is the one of the multi-platform index (ADR 0028 says how to move it).
FROM node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e AS base
# upgrade: the base image is pinned, so the Debian fixes published since then are applied here.
# OpenSSL is installed because the Prisma engines are picked by the OpenSSL they find, in the stage
# that downloads them and in the one that loads them. procps provides `ps`, which the memory guard of
# the watchdog and the check for a browser left behind use (the slim image has none).
# APT_CACHE_BUST: CI caches the layers (type=gha), and the text of the RUN below never changes, so
# its layer would stay cached and never receive a Debian fix. CI passes the day and a digest of what
# the Debian archive lists (scripts/apt-cache-key.sh), so this layer, and every layer built on it (the
# browser's too), is rebuilt when the archive changes. Whoever builds elsewhere passes the ISO week.
ARG APT_CACHE_BUST=dev
RUN apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends openssl procps \
  && rm -rf /var/lib/apt/lists/*
# The browser is the one of Debian, below: puppeteer must never download its own
ENV PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /app

FROM base AS pnpm
# The Git hooks are for laptops: they have nothing to hook into inside an image
ENV HUSKY=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm applies the patch of whatsapp-web.js while it installs
COPY patches patches

# Everything the build needs, development tools included
FROM pnpm AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json nest-cli.json prisma.config.ts ./
COPY prisma prisma
COPY src src
RUN pnpm db:generate && pnpm build

# Only what runs. Scripts are off (the install hooks are for development), so the Prisma schema
# engine is fetched explicitly, and the build fails if it is not there: the runtime stage cannot
# download anything. The library is loaded only when a session starts, so nothing in the smoke of CI
# would notice a missing patch: the build looks for a line only the patch has (the marker the send
# reads to tell a failure after the dispatch) and fails without it.
FROM pnpm AS prod-deps
RUN pnpm install --prod --frozen-lockfile --ignore-scripts \
  && node_modules/.bin/prisma --version \
  && find node_modules/.pnpm -name 'schema-engine-*' -type f | grep -q . \
  && { grep -q 'afterDispatch: true' node_modules/whatsapp-web.js/src/Client.js \
    || { echo 'the whatsapp-web.js patch is not in the image' >&2; exit 1; }; }

FROM base AS runtime
# chromium: the browser of the sessions, with the fonts it renders the page with. ffmpeg: the library
# converts media with it. tini: the init of the container. A browser leaves processes behind that Node
# never collects, and the check for a browser left by a dead gateway expects its parent to be pid 1,
# which therefore must not be the gateway itself.
# The Chromium sandbox package is left out on purpose: it is a setuid binary, and the browser runs
# with --no-sandbox inside a container that is the boundary (ADR 0028).
# Then what nothing here runs goes away: npm, corepack and yarn ship with the base image and bundle
# their own copies of tar, undici and others that get vulnerabilities (the entrypoint calls node
# directly), and no program of the image needs to become another user.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates chromium ffmpeg fonts-liberation tini \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
  && find / -xdev -type f -perm /6000 -exec chmod a-s {} +
ENV NODE_ENV=production
# The Prisma CLI checks for updates and reports telemetry unless told not to; the migration that runs
# at start has no business calling out
ENV CHECKPOINT_DISABLE=1
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
# The home of the user cannot be written on a read-only root, and the browser needs somewhere for its
# configuration, its crash reports and the cache of the fonts
ENV XDG_CONFIG_HOME=/tmp/.config \
    XDG_CACHE_HOME=/tmp/.cache
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/package.json ./
COPY --from=build /app/prisma.config.ts ./
COPY --from=build /app/prisma prisma
COPY --chmod=755 docker-entrypoint.sh ./

# The saved logins and the WhatsApp Web cache live under /data, the only folder the gateway keeps
# anything in; mount a volume that survives there. The gateway refuses to start on a folder it cannot
# write, and /app belongs to root, so the folders exist and belong to the user the process runs as.
ENV WWEBJS_DATA_PATH=/data/wwebjs_auth \
    WWEB_CACHE_PATH=/data/wwebjs_cache
RUN mkdir -p /data/wwebjs_auth /data/wwebjs_cache \
  && chown -R node:node /data \
  && chmod 700 /data/wwebjs_auth /data/wwebjs_cache
VOLUME /data

USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "./docker-entrypoint.sh"]
