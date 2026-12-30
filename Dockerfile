# Simple Docker build for ODATANO - matches CI setup
FROM node:26.15.1-alpine

# Build arguments for the image labels. The release build passes the tag version.
ARG VERSION=dev
ARG BUILD_DATE
ARG VCS_REF

WORKDIR /app

# Copy package files first for better caching
COPY package*.json ./
COPY patches ./patches

# --ignore-scripts is required. The prepare script runs tsc, which fails with TS5058
# while only the manifests exist. The real build runs below, after the source is copied.
# patch-package is the other half of prepare: it applies the library patches of patches/.
RUN npm ci --ignore-scripts && npx patch-package

# Copy source code
COPY . .

# Best-effort native build of the optional pkcs11js. Alpine has no gyp toolchain,
# so it fails and HSM is unavailable in this image. No other dependency needs install scripts.
RUN npm rebuild pkcs11js || echo "pkcs11js native build skipped (optional; HSM unavailable in this image)"

# Compile TypeScript in place. `cds serve srv` resolves each @impl as srv/<name>.js next to its .cds,
# and the runtime image has no TypeScript loader. `npm run build` emits into dist/, which nothing serves.
RUN npm run build:plugin

# The SQLite seed, deployed with schema evolution so a volume started from it can take later versions.
# Its binding comes from the same script as at runtime; the image holds no other database configuration.
RUN CDS_CONFIG="$(ODATANO_DB_PATH=/app/db.sqlite node docker/cds-config.mjs --db-only)" \
    node --no-warnings=ExperimentalWarning docker/deploy-schema.mjs

# The DB adapters are devDependencies but this image serves from one, so both become dependencies of the
# image's manifest, at the versions in package-lock.json. npm keeps an optional peer the lockfile holds, so
# the entries of @sap/cds-dk (peer of postgres) and better-sqlite3 (peer of sqlite; node:sqlite serves) go first.
RUN ADAPTERS="$(node -p 'const p = require("./package-lock.json").packages; ["@cap-js/sqlite", "@cap-js/postgres"].map(n => n + "@" + p["node_modules/" + n].version).join(" ")')" \
 && npm prune --omit=dev \
 && npm pkg delete devDependencies \
 && node -e 'const fs = require("fs"); const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")); for (const k of Object.keys(lock.packages)) if (/^node_modules\/(@sap\/cds-dk|better-sqlite3)(\/|$)/.test(k)) delete lock.packages[k]; fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2));' \
 && npm install --ignore-scripts --save-exact $ADAPTERS \
 && npm ls --all > /dev/null

# The installs above must leave the patched libraries untouched: redeemers are still written as a map.
RUN node -e 'const lib = require("./srv/blockchain/transaction-building/redeemer-encoding.js").libraryWithoutRedeemerMap(); if (lib) { console.error(lib + " lost its patch"); process.exit(1); }'

# Add metadata labels
LABEL org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.title="ODATANO" \
      org.opencontainers.image.description="SAP CAP OData service for Cardano blockchain" \
      org.opencontainers.image.vendor="ODATANO"

# The service runs in CAP's production profile. Set here, after the build, which needs the dev tools.
ENV NODE_ENV=production

# The build steps above ran as root; the runtime user is `node`. SQLite needs
# write access to the DB file AND the directory (WAL/journal files), otherwise
# startup dies with "attempt to write a readonly database".
RUN chown node:node /app /app/*.sqlite* 2>/dev/null || chown node:node /app

# /data holds the SQLite file on a fresh volume; the runtime user must own it.
RUN chmod +x /app/docker/entrypoint.sh && mkdir -p /data && chown node:node /data

# Run as non-root user for security
USER node

# Expose port
EXPOSE 4004

# getLiveness() answers without credentials under every auth kind. A path that needs a login
# would return 401 to the probe and leave the container unhealthy for good.
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD wget --quiet --tries=1 --spider "http://localhost:4004/odata/v4/cardano-indexer/getLiveness()" || exit 1

# Start service: the entrypoint builds CDS_CONFIG (auth) from the environment and
# execs node as PID 1 (docker/cds-config.mjs, docker/entrypoint.sh).
ENTRYPOINT ["/app/docker/entrypoint.sh"]
