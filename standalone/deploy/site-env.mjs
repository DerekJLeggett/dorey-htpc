/**
 * The write Caddy's environment file is made with, kept out of deploy.mjs so a
 * test can run it against a temporary file.
 *
 * `SITE_NAMES` is quoted because it holds two names: unquoted, an operator who
 * sources the file by hand gets `www.<site>: command not found` and a truncated
 * list. `SUDO` is a variable for the same reason `SITE_ENV` is — the box needs
 * `sudo`, a test does not.
 */
export const SITE_ENV_WRITE = String.raw`
# Quoted: SITE_NAMES holds two names, and an operator who sources this file by
# hand must get both rather than "www.<site>: command not found".
printf 'SITE_ADDRESS=%s\nSITE_NAMES="%s"\n' "$SITE" "$names" | $SUDO tee "$SITE_ENV" >/dev/null
`;
