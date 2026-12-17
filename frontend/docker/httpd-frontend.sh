#!/bin/bash
# Enable the modules the vhost needs (httpd:2.4 ships them, uncommented at
# runtime because the container fs is writable), then run Apache in the
# foreground as the container's main process.
set -euo pipefail

CONF=/usr/local/apache2/conf/httpd.conf

enable_module() {
    local mod="$1"
    if ! grep -qE "^LoadModule ${mod}[ _]" "$CONF"; then
        sed -ri "s/^#(LoadModule ${mod}[ _].*)$/\1/" "$CONF"
    fi
}

# Static host only: headers (HLS cache) + deflate/filter (compression).
for m in headers_module deflate_module filter_module; do
    enable_module "$m"
done
# Include our vhost
if ! grep -qE "^Include .*httpd-vhost.conf" "$CONF"; then
    printf '\n# Web tier vhost\nInclude conf/extra/httpd-vhost.conf\n' >> "$CONF"
fi

exec httpd -DFOREGROUND
