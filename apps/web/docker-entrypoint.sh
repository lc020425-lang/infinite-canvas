#!/bin/sh
set -e

# Executed automatically by the official nginx image entrypoint through /docker-entrypoint.d/*.sh before nginx starts.
# Generate runtime config.js from environment variables. Each analytics provider has an independent variable;
# unset providers remain disabled, load no scripts, and send no external requests. Multiple providers may be enabled together.

# GA4 and Baidu IDs contain only letters, numbers, and hyphens. Remove other characters
# so quotes and similar values cannot break the JavaScript strings in config.js as a defense-in-depth measure.
sanitize_id() {
    printf '%s' "$1" | tr -cd 'A-Za-z0-9-'
}

GA4_ID=$(sanitize_id "${ANALYTICS_GA4_ID:-}")
BAIDU_ID=$(sanitize_id "${ANALYTICS_BAIDU_ID:-}")
GATEWAY=0
if [ -n "${TUHUI_API_ORIGIN:-}" ]; then
    if ! printf '%s\n' "$TUHUI_API_ORIGIN" | grep -Eq '^https?://([A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\])(:[0-9]+)?$'; then
        echo 'TUHUI_API_ORIGIN 需要 http(s)://主机[:端口]' >&2
        exit 1
    fi
    TUHUI_HOST=$(printf '%s' "$TUHUI_API_ORIGIN" | sed -E 's|^https?://||')
    RESOLVERS=$(awk '$1 == "nameserver" && $2 != "" { if ($2 ~ /:/) printf "[%s] ", $2; else printf "%s ", $2 }' /etc/resolv.conf 2>/dev/null | sed 's/[[:space:]]*$//')
    if [ -z "$RESOLVERS" ]; then
        RESOLVERS="127.0.0.11"
    fi
    sed -e "s|__TUHUI_ORIGIN__|$TUHUI_API_ORIGIN|g" \
        -e "s|__TUHUI_HOST__|$TUHUI_HOST|g" \
        -e "s|__TUHUI_RESOLVER__|$RESOLVERS|g" \
        /etc/nginx/tuhui.conf.template > /etc/nginx/conf.d/tuhui-routes.inc
    GATEWAY=1
else
    : > /etc/nginx/conf.d/tuhui-routes.inc
fi

cat > /usr/share/nginx/html/config.js <<EOF
window.__RUNTIME_CONFIG__ = {
  TUHUI_GATEWAY: "$GATEWAY",
  ANALYTICS_GA4_ID: "${GA4_ID}",
  ANALYTICS_BAIDU_ID: "${BAIDU_ID}"
};
EOF
