#!/usr/bin/env node
/**
 * One command to put this drive on a small Linux box.
 *
 *   node deploy.mjs
 *   SITE_ADDRESS=44-236-92-101.nip.io node deploy.mjs
 *
 * It builds the page here (never on the box: a 512 MB–1 GB instance is not a
 * build machine), ships `host/`, the build and `deploy/` over ssh, installs the
 * systemd unit — and Caddy, when SITE_ADDRESS names a host that resolves to the
 * box — restarts, and only then checks the deployed host against its own
 * contract: `/health`, `/config.js`, `/room/status`, the page, a malformed
 * request line that once killed the process, and (with a site) TLS and `wss://`.
 *
 * A fresh Debian-ish box needs only `ssh`, `curl`, `tar` and `xz`, plus
 * passwordless sudo for the deploying user. Node is installed there if it is
 * missing, from the official tarball with its published checksum.
 *
 * Environment:
 *   DEPLOY_HOST   (203.0.113.20)   DEPLOY_USER (admin)   DEPLOY_PORT (22)
 *   DEPLOY_KEY    (~/.ssh/id_ed25519)
 *   DEPLOY_ROOT   (/opt/drive)
 *   SITE_ADDRESS  (unset)  a name that resolves here; turns on TLS via Caddy
 *   AZ511_API_KEY (unset)  the traffic key, written to /etc/drive/drive.env
 *   SKIP_BUILD    (unset)  ship drive/dist and the /app build as they are
 *   DEPLOY_DOWNLOADS (downloads)  files to serve under /downloads
 *   ALLOW_PLAIN_HTTP (unset)  take :80 from Caddy on a box that has TLS
 *   DEPLOY_DRY    (unset)  print the plan and run nothing
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DOWNLOADS_INSTALL } from './deploy/downloads-install.mjs';
import { ORIGIN_PROBES } from './deploy/origin-probes.mjs';
import { PLAIN_HTTP_GUARD } from './deploy/plain-http-guard.mjs';
import { SITE_ENV_WRITE } from './deploy/site-env.mjs';
import { findInstaller, findUpdater, updaterManifest } from './deploy/updater-manifest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const setting = (name, fallback = '') => (process.env[name] ?? '').trim() || fallback;

const config = {
  host: setting('DEPLOY_HOST', '203.0.113.20'),
  user: setting('DEPLOY_USER', 'admin'),
  key: setting('DEPLOY_KEY', join(homedir(), '.ssh', 'id_ed25519')),
  port: setting('DEPLOY_PORT', '22'),
  root: setting('DEPLOY_ROOT', '/opt/drive'),
  site: setting('SITE_ADDRESS'),
  az511: setting('AZ511_API_KEY'),
  skipBuild: setting('SKIP_BUILD') !== '',
  // The PWA under /app and the files under /downloads share the origin (see
  // deploy/Caddyfile); this directory is where installers are staged.
  downloads: setting('DEPLOY_DOWNLOADS', join(HERE, 'downloads')),
  // Taking :80 from Caddy on a box that already serves TLS is an outage, not
  // a fallback, so it has to be asked for by name.
  allowPlain: setting('ALLOW_PLAIN_HTTP') === '1',
  dry: setting('DEPLOY_DRY') !== '',
};

function say(message) {
  console.log(`deploy: ${message}`);
}
function fail(message) {
  console.error(`deploy: ${message}`);
  process.exit(1);
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  const source = fileURLToPath(import.meta.url);
  console.log(`usage: node ${source.split(/[\\/]/).pop()} [--help]\n\n${say('reads DEPLOY_HOST, DEPLOY_USER, DEPLOY_KEY, DEPLOY_PORT, DEPLOY_ROOT, SITE_ADDRESS, SKIP_BUILD, DEPLOY_DRY from the environment')}`);
  process.exit(0);
}

const HOSTNAME = /^[A-Za-z0-9._-]+$/;
const PATH_ON_BOX = /^\/[A-Za-z0-9._\-/]*$/;
const SITE = /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/;

if (!HOSTNAME.test(config.host)) fail(`DEPLOY_HOST "${config.host}" is not a host name`);
if (!HOSTNAME.test(config.user)) fail(`DEPLOY_USER "${config.user}" is not a user name`);
if (!/^[0-9]+$/.test(config.port)) fail(`DEPLOY_PORT "${config.port}" is not a port`);
if (!PATH_ON_BOX.test(config.root) || config.root.length < 2) fail(`DEPLOY_ROOT "${config.root}" is not an absolute path`);
if (config.site && !SITE.test(config.site)) fail(`SITE_ADDRESS "${config.site}" is not a host name`);
// A key is written into a shell assignment and into an env file, so it has to be
// a key — no quotes, newlines or shell words.
if (config.az511 && !/^[A-Za-z0-9._~-]{8,200}$/.test(config.az511)) {
  fail('AZ511_API_KEY is not a key: letters, digits, dot, underscore, tilde and dash only');
}
if (!existsSync(config.key)) fail(`no ssh key at ${config.key} — set DEPLOY_KEY`);

/** Every command, or its printed form when DEPLOY_DRY is set. */
function run(file, args, options = {}) {
  if (config.dry) {
    console.log(`  ${file} ${args.join(' ')}`);
    return;
  }
  const result = spawnSync(file, args, { stdio: 'inherit', cwd: HERE, ...options });
  if (result.error) fail(`${file}: ${result.error.message}`);
  if (result.status !== 0) fail(`${file} exited ${result.status}`);
}

const target = `${config.user}@${config.host}`;
// `-p` is the port to ssh and "preserve times" to scp; they must not share an
// option list, or scp reads the port number as a file to send.
const keyOptions = ['-i', config.key, '-o', 'StrictHostKeyChecking=accept-new'];
const sshOptions = [...keyOptions, '-p', config.port];
const scpOptions = [...keyOptions, '-P', config.port];

// 1. The page, built here.
if (config.skipBuild) {
  say('shipping drive/dist as it is (SKIP_BUILD)');
} else {
  say('building the page');
  // A `.cmd` shim is not an executable image, so on Windows npm is run by cmd
  // rather than spawned — `shell: true` would concatenate arguments, which Node
  // 22+ warns about and which is worth not teaching anyone.
  const windows = process.platform === 'win32';
  run(
    windows ? 'cmd.exe' : 'npm',
    windows ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build'],
    { cwd: join(HERE, 'drive') },
  );
}
if (!existsSync(join(HERE, 'drive', 'dist', 'drive', 'browser', 'index.html'))) {
  fail('no page at drive/dist/drive/browser — the build did not produce one');
}

// 1b. The PWA, under /app. Its base href and its service-worker scope are both
//     /app/, so a build made for any other prefix is refused rather than
//     shipped: the origin probe checks the same attribute on the box.
const appDir = join(HERE, '..', 'frontend', 'dist');
const appIndex = join(appDir, 'index.html');
const appBuilt = () =>
  existsSync(appIndex) && readFileSync(appIndex, 'utf8').includes('base href="/app/"');
if (!config.skipBuild && !appBuilt()) {
  say('building the PWA under /app');
  const windows = process.platform === 'win32';
  run(
    windows ? 'cmd.exe' : 'npm',
    windows
      ? ['/d', '/s', '/c', 'npm run build -- --base-href /app/']
      : ['run', 'build', '--', '--base-href', '/app/'],
    { cwd: join(HERE, '..', 'frontend') },
  );
}
if (!appBuilt()) {
  fail('no /app build at ../frontend/dist — build it with `npx ng build --base-href /app/`');
}

// 2. One archive: the host, the build, and the service definitions it installs.
const stage = mkdtempSync(join(tmpdir(), 'drive-deploy-'));
// `--force-local`: GNU tar reads a `C:` in a path as a remote host otherwise,
// which is what Git Bash on Windows hands it.
const archive = join(stage, 'payload.tgz');
// The PWA and the downloads are files under /var/www/html, not under $ROOT:
// stage them beside the archive so one upload carries the whole origin.
cpSync(appDir, join(stage, 'app'), { recursive: true });
mkdirSync(join(stage, 'downloads'), { recursive: true });
if (existsSync(config.downloads)) {
  cpSync(config.downloads, join(stage, 'downloads'), { recursive: true });
}
// A Tauri NSIS build is the Windows installer the About page links to; take
// the newest one when nothing was staged under that name.
const nsis = join(HERE, '..', 'frontend', 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const windowsInstaller = join(stage, 'downloads', 'thedorey-desktop-x64-setup.exe');
if (!existsSync(windowsInstaller) && existsSync(nsis)) {
  // By version, not by name: `TheDorey_0.2.883` sorts above `0.2.1018` as
  // text, and a text pick shipped the previous installer as "the newest".
  const newest = findInstaller(nsis);
  if (newest) {
    copyFileSync(join(nsis, newest.exe), windowsInstaller);
  }
}
// A signed build leaves the updater's own artifact and signature beside the
// installer, and the feed has to name a file the origin actually serves. Only
// the newest one travels: an older version's installer must not linger beside
// it, or a feed could name a file that is stale.
const newestUpdater = existsSync(nsis) ? findUpdater(nsis) : null;
if (newestUpdater) {
  for (const name of [newestUpdater.archive, `${newestUpdater.archive}.sig`]) {
    if (!existsSync(join(stage, 'downloads', name))) {
      copyFileSync(join(nsis, name), join(stage, 'downloads', name));
    }
  }
}
const downloads = readdirSync(join(stage, 'downloads')).length > 0;
if (!downloads) {
  rmdirSync(join(stage, 'downloads'));
}
// Tauri polls /downloads/latest.json. It can only be written from the signature
// the build made with TAURI_SIGNING_PRIVATE_KEY; a deploy cannot sign an update.
const updater = downloads ? findUpdater(join(stage, 'downloads')) : null;
if (updater && config.site) {
  writeFileSync(
    join(stage, 'downloads', 'latest.json'),
    `${JSON.stringify(
      updaterManifest({ ...updater, site: config.site, notes: `TheDorey ${updater.version}` }),
      null,
      2,
    )}\n`,
  );
  say(`the updater feed names ${updater.archive}`);
} else if (updater) {
  say('an updater archive is staged, but SITE_ADDRESS is unset: no latest.json');
} else {
  say('no signed updater archive (build with TAURI_SIGNING_PRIVATE_KEY): latest.json stays absent');
}
say(`packing host/, the build, the /app PWA${downloads ? ' and downloads/' : ''}`);
run('tar', [
  '--force-local',
  '-czf', archive,
  '--exclude', 'host/data',
  '--exclude', 'host/test',
  'host', 'drive/dist/drive/browser', 'deploy',
  '-C', stage, 'app',
  ...(downloads ? ['downloads'] : []),
]);

// 3. Ship it.
say(`shipping to ${target}`);
run('scp', [...scpOptions, archive.replace(/\\/g, '/'), `${target}:/tmp/drive-deploy.tgz`]);

// 4. Install on the box. `ROOT` and `SITE` arrive as environment, so the script
//    below contains no interpolation and every shell dollar is its own.
// The traffic key travels in this script — over ssh's encrypted stdin — and not
// in the ssh command line, where `ps` on either end could read it.
const remote = `
AZ511_KEY='${config.az511}'
set -euo pipefail
cd /tmp

# 2026-12-11: a deploy with no SITE_ADDRESS disabled the Caddy that already held
# a live certificate, and https://thedorey.com was refused until someone put it
# back. This runs before anything is written, so a refusal leaves the box
# exactly as it was — no port change, no restart, no outage. The guard itself
# lives in deploy/plain-http-guard.mjs, where a test can run it without a box.
SITE_ENV=/etc/caddy/site.env
# sudo on the box; the site.env write below takes it as a variable so a test
# can point it at a temporary file.
SUDO=sudo
${PLAIN_HTTP_GUARD}

if ! command -v node >/dev/null 2>&1; then
  echo "deploy: installing Node 22"
  base=$(curl -fsSL -o /dev/null -w '%{url_effective}' https://nodejs.org/dist/latest-v22.x/)
  curl -fsSLO "\${base}SHASUMS256.txt"
  file=$(grep -oE 'node-v22\\.[0-9]+\\.[0-9]+-linux-x64\\.tar\\.xz' SHASUMS256.txt | head -1)
  curl -fsSLO "\${base}\${file}"
  grep -F "  \${file}" SHASUMS256.txt | sha256sum -c -
  sudo mkdir -p /opt/node
  sudo tar -xJf "\${file}" -C /opt/node --strip-components=1
  sudo ln -sf /opt/node/bin/node /usr/local/bin/node
  sudo ln -sf /opt/node/bin/npm /usr/local/bin/npm
  sudo ln -sf /opt/node/bin/npx /usr/local/bin/npx
  rm -f "\${file}" SHASUMS256.txt
fi

echo "deploy: the service user and its record"
sudo id drive >/dev/null 2>&1 || sudo useradd --system --home-dir /var/lib/drive --create-home --shell /usr/sbin/nologin drive
sudo mkdir -p "$ROOT" /etc/drive /var/lib/drive
sudo chown -R drive:drive /var/lib/drive

echo "deploy: unpacking $ROOT"
sudo tar -xzf /tmp/drive-deploy.tgz -C "$ROOT" --exclude app --exclude downloads
sudo chown -R root:root "$ROOT"
sudo chmod -R a+rX "$ROOT"

# The PWA and the downloads are Caddy's files, not the host's: they live under
# /var/www/html, which is the root the Caddyfile's /app and /downloads
# handlers read. Extracting only those members leaves $ROOT free of them.
echo "deploy: the /app PWA and /downloads"
sudo mkdir -p /var/www/html
sudo tar -xzf /tmp/drive-deploy.tgz -C /var/www/html app
# The /downloads half lives in deploy/downloads-install.mjs, where a test can run
# it: a listing piped straight into grep -q takes SIGPIPE, pipefail makes that a
# false condition, and the whole block was quietly skipped.
ARCHIVE=/tmp/drive-deploy.tgz
WEBROOT=/var/www/html
LIST=/tmp/drive-deploy.list
${DOWNLOADS_INSTALL}
sudo rm -f /tmp/drive-deploy.tgz
sudo chown -R root:root /var/www/html
sudo chmod -R a+rX /var/www/html

echo "deploy: the unit"
sudo install -m 644 "$ROOT/deploy/drive.service" /etc/systemd/system/drive.service

# HOST/PORT are the only lines this script owns; anything else in the file —
# AZ511_API_KEY, say — is left exactly as the operator wrote it.
if [ -z "$SITE" ]; then bind_host=0.0.0.0; bind_port=80; else bind_host=127.0.0.1; bind_port=8090; fi
sudo touch /etc/drive/drive.env
sudo chmod 600 /etc/drive/drive.env
sudo sed -i '/^HOST=/d;/^PORT=/d' /etc/drive/drive.env
printf 'HOST=%s\\nPORT=%s\\n' "$bind_host" "$bind_port" | sudo tee -a /etc/drive/drive.env >/dev/null

# The key is only ever written, never printed, and only when one was given:
# an operator may have set it on the box already.
if [ -n "$AZ511_KEY" ]; then
  sudo sed -i '/^AZ511_API_KEY=/d' /etc/drive/drive.env
  printf 'AZ511_API_KEY=%s\\n' "$AZ511_KEY" | sudo tee -a /etc/drive/drive.env >/dev/null
  echo "deploy: traffic key set in /etc/drive/drive.env (not printed)"
fi

# Port 80 has one owner at a time, and it changes hands here: with no site the
# host takes it back from Caddy BEFORE it starts, and with a site Caddy asks for
# it only after the host has moved to the loopback. Getting this order wrong is
# a host that cannot bind, restarted every two seconds until systemd gives up.
if [ -z "$SITE" ] && systemctl is-enabled caddy >/dev/null 2>&1; then
  # Only a box with no site file reaches this now (see the guard at the top):
  # an explicit ALLOW_PLAIN_HTTP=1 was asked for, or this is a fresh plain box.
  echo "deploy: no SITE_ADDRESS — stopping Caddy so the host can have :80"
  sudo systemctl disable --now caddy
fi

sudo systemctl daemon-reload
sudo systemctl enable drive >/dev/null 2>&1 || true
sudo systemctl restart drive
sleep 2

if [ -n "$SITE" ]; then
  if ! command -v caddy >/dev/null 2>&1; then
    echo "deploy: installing Caddy"
    tag=$(curl -fsSL https://api.github.com/repos/caddyserver/caddy/releases/latest | sed -n 's/.*"tag_name": *"v\\([^"]*\\)".*/\\1/p' | head -1)
    task=caddy_\${tag}_linux_amd64.tar.gz
    curl -fsSLo "/tmp/\${task}" "https://github.com/caddyserver/caddy/releases/download/v\${tag}/\${task}"
    # Caddy publishes SHA-512, not SHA-256, and sha256sum -c rejects that file
    # as unformatted rather than as a mismatch — which looks like a bad download.
    if curl -fsSLo /tmp/caddy-sums.txt "https://github.com/caddyserver/caddy/releases/download/v\${tag}/caddy_\${tag}_checksums.txt"; then
      ( cd /tmp && sha512sum -c --ignore-missing caddy-sums.txt )
    else
      echo "deploy: Caddy \${tag} publishes no checksum file — relying on https"
    fi
    tar -xzf "/tmp/\${task}" -C /tmp caddy
    sudo install -m 755 /tmp/caddy /usr/local/bin/caddy
    rm -f "/tmp/\${task}" /tmp/caddy /tmp/caddy-sums.txt
    sudo id caddy >/dev/null 2>&1 || sudo useradd --system --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy
  fi
  echo "deploy: Caddy in front, for $SITE"
  sudo mkdir -p /etc/caddy /var/lib/caddy
  sudo chown caddy:caddy /var/lib/caddy
  sudo install -m 644 "$ROOT/deploy/Caddyfile" /etc/caddy/Caddyfile
  sudo install -m 644 "$ROOT/deploy/caddy.service" /etc/systemd/system/caddy.service
  # A certificate for the apex alone leaves https://www.<site> refusing to
  # connect while http://www.<site> still answers, which is the half-broken
  # state a visitor finds. www joins the certificate only when it resolves to
  # this same box: asking for a name that does not would fail the whole order.
  names="$SITE"
  apex_ip=$(getent hosts "$SITE" | awk '{print $1; exit}')
  www_ip=$(getent hosts "www.$SITE" 2>/dev/null | awk '{print $1; exit}' || true)
  if [ -n "$www_ip" ] && [ "$www_ip" = "$apex_ip" ]; then names="$SITE www.$SITE"; fi
  echo "deploy: certificate names: $names"
  ${SITE_ENV_WRITE}
  sudo chmod 644 /etc/caddy/site.env
  sudo systemctl daemon-reload
  sudo systemctl enable caddy >/dev/null 2>&1 || true
  sudo systemctl restart caddy
fi

echo "deploy: checking the deployed host"
curl -fsS http://127.0.0.1:$bind_port/health | grep -q '"ok":true'
curl -fsS http://127.0.0.1:$bind_port/config.js | grep -q '__THEDOREY_DRIVE_ROOM__'
curl -fsS http://127.0.0.1:$bind_port/room/status | grep -q '"room":"free-for-all"'
curl -fsS -o /dev/null http://127.0.0.1:$bind_port/
curl -fsS -o /dev/null http://127.0.0.1:$bind_port/maplibre/maplibre-gl-worker.mjs
# A leading double slash is one path, so it is the page and not a refusal —
# the same shape the page's CI asserts. (No backticks here: this whole script
# is one template literal.)
test "$(curl --path-as-is -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$bind_port//)" = 200
curl -fsS http://127.0.0.1:$bind_port//config.js | grep -q '__THEDOREY_DRIVE_ROOM__'
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$bind_port/nope.txt)" = 404

if [ -n "$AZ511_KEY" ]; then
  curl -fsS http://127.0.0.1:$bind_port/api/az511/status | grep -q '"configured":true'
  code=$(curl -s -o /tmp/az511-check.json -w '%{http_code}' http://127.0.0.1:$bind_port/api/az511/events)
  if [ "$code" = 200 ]; then
    echo "deploy: AZ 511 answered the feed"
  else
    # A refused key is the key's problem, not the deploy's — but it is said
    # loudly, because a page whose traffic chip is broken should not look green.
    echo "deploy: WARNING AZ 511 answered $code — $(head -c 200 /tmp/az511-check.json)"
  fi
  if grep -qF "$AZ511_KEY" /tmp/az511-check.json; then
    echo "deploy: the traffic key leaked into a response" >&2
    exit 1
  fi
  rm -f /tmp/az511-check.json
fi

if [ -n "$SITE" ]; then
  # The certificate may take a few seconds on a first deploy; the loop is the
  # difference between "issued" and "asked too early".
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS --resolve "$SITE:443:127.0.0.1" "https://$SITE/health" >/dev/null 2>&1; then break; fi
    sleep 3
  done
  curl -fsS --resolve "$SITE:443:127.0.0.1" "https://$SITE/health" | grep -q '"ok":true'
  curl -fsS --resolve "$SITE:443:127.0.0.1" "https://$SITE/config.js" | grep -q "wss://$SITE"
  curl -fsS --resolve "$SITE:443:127.0.0.1" -o /dev/null "https://$SITE/"
  curl -fsS --resolve "$SITE:443:127.0.0.1" -o /dev/null "https://$SITE/maplibre/maplibre-gl-worker.mjs"
  # The probes live in deploy/origin-probes.mjs so a test can run the same
  # shell against a local server; here they ask the box over TLS.
  BASE="https://$SITE"
  CURL_OPTS="--resolve $SITE:443:127.0.0.1"
${ORIGIN_PROBES}
  if [ "$names" != "$SITE" ]; then
    # www has its own certificate, which is a second order and can still be
    # finishing when the apex already answers — so wait for it rather than
    # calling a green deploy red.
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
      if curl -s -o /dev/null --resolve "www.$SITE:443:127.0.0.1" "https://www.$SITE/health" 2>/dev/null; then break; fi
      sleep 3
    done
    test "$(curl -s -o /dev/null -w '%{http_code}' --resolve "www.$SITE:443:127.0.0.1" "https://www.$SITE/")" = 301
    curl -sI --resolve "www.$SITE:443:127.0.0.1" "https://www.$SITE/" | grep -qi "location: https://$SITE/"
  fi
fi

echo "deploy: installed —"
systemctl is-active drive || true
curl -fsS http://127.0.0.1:$bind_port/health
echo
if [ -n "$SITE" ]; then systemctl is-active caddy || true; fi
`;

// 5. The box does the work; a non-zero status here means the deploy is not done.
if (config.dry) {
  console.log(
    `  ssh ${sshOptions.join(' ')} ${target} 'env ROOT=${config.root} SITE=${config.site} ALLOW_PLAIN_HTTP=${config.allowPlain ? '1' : ''} bash -s' <<'REMOTE'\n${remote}REMOTE`,
  );
} else {
  const result = spawnSync(
    'ssh',
    [
      ...sshOptions,
      target,
      `env ROOT=${config.root} SITE=${config.site} ALLOW_PLAIN_HTTP=${config.allowPlain ? '1' : ''} bash -s`,
    ],
    { input: remote, stdio: ['pipe', 'inherit', 'inherit'], cwd: HERE },
  );
  if (result.error) fail(`ssh: ${result.error.message}`);
  if (result.status !== 0) fail(`the box exited ${result.status} — nothing here is verified`);
}

// 6. What this machine can see of it. A firewall is not a deploy failure, so
//    an unreachable port is a warning with the reason, never a green tick.
async function probe(url) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    return String(response.status);
  } catch (error) {
    return `unreachable (${error.cause?.code ?? error.name})`;
  }
}

if (!config.dry) {
  const plain = `http://${config.host}/`;
  say(`${plain} → ${await probe(plain)}`);
  if (config.site) {
    const secure = `https://${config.site}/`;
    const status = await probe(secure);
    say(`${secure} → ${status}`);
    const room = await probe(`https://${config.site}/config.js`);
    say(`https://${config.site}/config.js → ${room}`);
    if (status !== '200') {
      console.warn(
        `deploy: ${config.site} answers ${status} from here. The certificate is issued and Caddy is serving it on the box; ` +
          'what is left is the instance firewall — open 443 in the Lightsail networking tab (and 80 is already open).',
      );
    }
  }
}

rmSync(stage, { recursive: true, force: true });
process.exit(0);
