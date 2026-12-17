/**
 * The half of a deploy that puts the installers under /var/www/html.
 *
 * 2026-12-13: the listing was piped straight into `grep -q`. grep exits on its
 * first match, tar takes SIGPIPE, and `set -o pipefail` turned that into a false
 * condition — so this block was skipped and the origin went on serving a
 * previous version's installers and update feed. The listing goes to a file
 * first, and is removed either way.
 *
 * 2026-12-14: /downloads is shared. The frontend deploy publishes the Linux
 * .deb and its signature into the same directory, and replacing the directory
 * whole here deleted them on every drive deploy — the About page's Linux link
 * 404'd until the next frontend deploy put it back. This deploy now drops only
 * its own artifacts, and only when it is shipping replacements for them.
 *
 * `ARCHIVE`, `WEBROOT`, `LIST` and `SUDO` are variables for the same reason
 * `SITE_ENV` is: a test runs this against a temporary directory, without sudo.
 */
export const DOWNLOADS_INSTALL = `
$SUDO tar -tzf "$ARCHIVE" > "$LIST"
if grep -q '^downloads/' "$LIST"; then
  $SUDO mkdir -p "$WEBROOT/downloads"
  # Only a deploy that carries a Windows installer drops a previous version's:
  # the feed already on the origin may still name it, and a feed that names a
  # deleted file is a 404 on every install. Anything else under /downloads —
  # the Linux .deb and its signature, a legacy file — is not this deploy's.
  if grep -qE '^downloads/TheDorey_[0-9.]+_x64-setup\\.(exe|nsis\\.zip)$' "$LIST"; then
    for old in "$WEBROOT"/downloads/TheDorey_*_x64-setup.exe "$WEBROOT"/downloads/TheDorey_*_x64-setup.exe.sig "$WEBROOT"/downloads/TheDorey_*_x64-setup.nsis.zip "$WEBROOT"/downloads/TheDorey_*_x64-setup.nsis.zip.sig; do
      if [ -e "$old" ]; then $SUDO rm -f -- "$old"; fi
    done
  fi
  $SUDO tar -xzf "$ARCHIVE" -C "$WEBROOT" downloads
fi
rm -f "$LIST"
`;
