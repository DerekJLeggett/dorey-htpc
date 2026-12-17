/**
 * The refusal that stops a deploy from taking :80 away from Caddy.
 *
 * 2026-12-11: a deploy with no SITE_ADDRESS disabled the Caddy that already
 * held a live certificate, and https://thedorey.com was refused until someone
 * put it back. This runs before anything is written, so a refusal leaves the
 * box exactly as it was — no port change, no restart, no outage.
 *
 * `SITE_ENV` is where the box keeps the site it already serves; a test points
 * it at a temporary file, which is why it is a variable and not a literal.
 */
export const PLAIN_HTTP_GUARD = `
if [ -z "$SITE" ] && [ -s "$SITE_ENV" ] && [ "\${ALLOW_PLAIN_HTTP:-}" != "1" ]; then
  echo "deploy: refusing to take :80 from Caddy — this box already serves TLS" >&2
  echo "deploy: rerun with SITE_ADDRESS=$(sed -n 's/^SITE_ADDRESS=//p' "$SITE_ENV" | head -1) to deploy behind it," >&2
  echo "deploy: or ALLOW_PLAIN_HTTP=1 to drop TLS on purpose" >&2
  exit 1
fi
`;
