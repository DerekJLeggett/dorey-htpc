# frontend — Angular PWA served by Apache, the ONLY published port (:80).
#
# Build stage compiles the Angular app (node 22 matches the CI deploy);
# the runtime image serves frontend/dist as a static SPA:
#
#   /downloads/   -> desktop .deb staged by ../scripts/build-desktop-deb.sh
#                    (also bind-mounted live in docker-compose.yml)
#
# The old /api, /client-api and /ws-* reverse proxies to the backend and the
# Java client jar are gone with those services; the app is self-contained.
#
# Run:  docker compose up -d web   (from the repo root)

FROM node:22-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npx ng build --configuration=production

FROM httpd:2.4-bookworm
ENV TZ=America/Phoenix

# Our vhost replaces the default site; modules needed for the proxy are
# enabled at startup (see httpd-frontend.sh).
COPY docker/httpd-vhost.conf /usr/local/apache2/conf/extra/httpd-vhost.conf
COPY docker/httpd-frontend.sh /usr/local/bin/httpd-frontend.sh
RUN chmod +x /usr/local/bin/httpd-frontend.sh \
    && sed -ri 's/^Listen 80$/Listen 8085/' /usr/local/apache2/conf/httpd.conf

COPY --from=build /build/dist /usr/local/apache2/htdocs

EXPOSE 8085
# httpd-frontend foregrounds the daemon after enabling proxy modules.
CMD ["httpd-frontend.sh"]
