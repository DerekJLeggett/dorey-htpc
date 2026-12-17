/**
 * The shared-origin probes deploy.mjs runs on the box, kept as one string so a
 * test can run the same shell without a box.
 *
 * It is interpolated into the remote script after `BASE` (the origin to ask,
 * `https://$SITE` in production) and `CURL_OPTS` (`--resolve` there, empty when
 * the base already points at a reachable server) are set, and it exits non-zero
 * on anything that would make the origin lie about what it serves.
 */
export const ORIGIN_PROBES = String.raw`
  # The origin is shared (see deploy/Caddyfile): /app is the PWA and
  # /downloads are files. Both must be answered by Caddy's own handlers — a
  # 404 while nothing is deployed, a 200 once it is — never by the drive's SPA
  # fallback, which answers 200 html for every path and would hide the mistake.
  for shared in /app/ /downloads/latest.json; do
    code=$(curl -s --max-time 15 -o /tmp/shared-check.out -w '%{http_code}' $CURL_OPTS "$BASE$shared")
    case "$code" in
      404) echo "deploy: $shared → 404 (not deployed yet)" ;;
      200)
        if [ "$shared" = "/app/" ] && ! grep -q 'base href="/app/"' /tmp/shared-check.out; then
          echo "deploy: $shared answered 200 but not with the /app build — Caddy is proxying it into the drive" >&2
          exit 1
        fi
        echo "deploy: $shared → 200"
        ;;
      *)
        echo "deploy: $shared answered $code — Caddy is not routing that prefix" >&2
        exit 1
        ;;
    esac
  done
  rm -f /tmp/shared-check.out
  # The Linux installers live under the same /downloads, but the frontend
  # deploy publishes them and this one cannot build them (a Tauri .deb needs a
  # Linux toolchain). So a missing one is a warning: failing here would make
  # every drive deploy red on a file it does not own, and saying nothing is how
  # the whole directory came to be deleted with nobody noticing the 404.
  for installer in thedorey-desktop-amd64.deb thedorey-desktop-aarch64.deb; do
    code=$(curl -s --max-time 15 -o /dev/null -w '%{http_code}' $CURL_OPTS "$BASE/downloads/$installer")
    if [ "$code" = "200" ]; then
      echo "deploy: /downloads/$installer → 200"
    else
      echo "deploy: WARNING /downloads/$installer → $code — the About page's Linux link is dead; the frontend deploy publishes it (scripts/build-desktop-deb.sh on amd64, build-desktop-deb-arm64.sh on arm64)"
    fi
  done
  # The PWA registers ngsw-worker.js at scope /app/, so the worker and the
  # manifest it caches by must be servable there once the app is deployed. A
  # base-href build that ships without them stops precaching silently; nothing
  # deployed yet is fine, the routes were just verified.
  if curl -fsS --max-time 15 -o /dev/null $CURL_OPTS "$BASE/app/"; then
    for asset in ngsw.json ngsw-worker.js; do
      if ! curl -fsS --max-time 15 -o /dev/null $CURL_OPTS "$BASE/app/$asset"; then
        echo "deploy: /app/$asset is not served — the PWA cannot register its worker" >&2
        exit 1
      fi
    done
    type=$(curl -s --max-time 15 -o /dev/null -w '%{content_type}' $CURL_OPTS "$BASE/app/ngsw-worker.js")
    case "$type" in
      *javascript*) ;;
      *)
        echo "deploy: ngsw-worker.js served as $type — a browser will refuse to register it" >&2
        exit 1
        ;;
    esac
    echo "deploy: the PWA's service worker is servable under /app/"
  fi
`;
