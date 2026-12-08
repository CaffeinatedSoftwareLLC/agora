#!/usr/bin/env bash
# Runs agora-ui/nginx.conf in a real nginx against a stub API and checks the
# response headers that #127 depends on: the /admin page and API share URLs, so
# the Accept header picks the representation and both must send Vary: Accept.
#
# Needs Docker and the nginx:alpine image. Uses throwaway containers and a
# throwaway network named agora-nginx-test-<pid>; removes them on exit.
#   bash scripts/test-nginx-routes.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TAG="agora-nginx-test-$$"
NET="$TAG"
API="$TAG-api"
WEB="$TAG-web"
MCP="$TAG-mcp"
PORT="${NGINX_TEST_PORT:-18089}"
TMPD="$(mktemp -d)"

# On Git Bash, docker.exe needs Windows host paths and untouched container paths.
dk() { MSYS_NO_PATHCONV=1 docker "$@"; }
hostpath() { if command -v cygpath >/dev/null; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

cleanup() {
    dk rm -f "$WEB" "$API" "$MCP" >/dev/null 2>&1 || true
    dk network rm "$NET" >/dev/null 2>&1 || true
    rm -rf "$TMPD"
}
trap cleanup EXIT

dk network create "$NET" >/dev/null

# Stub API: every path answers JSON, so a proxied response is recognisable.
dk create --name "$API" --network "$NET" --network-alias api nginx:alpine >/dev/null
cat > "$TMPD/api.conf" <<'EOF'
server {
    listen 3000;
    # No limit of its own, so a 413 in the size checks below can only come from the web nginx
    client_max_body_size 0;
    default_type application/json;
    location / { return 200 '{"stub":"api"}'; }
}
EOF
dk cp "$(hostpath "$TMPD/api.conf")" "$API:/etc/nginx/conf.d/default.conf" >/dev/null
dk start "$API" >/dev/null

# Stub MCP endpoint (the mcp service, agora-mcp http): answers its own JSON.
dk create --name "$MCP" --network "$NET" --network-alias mcp nginx:alpine >/dev/null
cat > "$TMPD/mcp.conf" <<'EOF'
server {
    listen 3100;
    default_type application/json;
    location / { return 200 '{"stub":"mcp"}'; }
}
EOF
dk cp "$(hostpath "$TMPD/mcp.conf")" "$MCP:/etc/nginx/conf.d/default.conf" >/dev/null
dk start "$MCP" >/dev/null

dk create --name "$WEB" --network "$NET" -p "127.0.0.1:$PORT:80" nginx:alpine >/dev/null
dk cp "$(hostpath "$ROOT/agora-ui/nginx.conf")" "$WEB:/etc/nginx/conf.d/default.conf" >/dev/null
echo '<!doctype html><title>app shell</title>' > "$TMPD/index.html"
dk cp "$(hostpath "$TMPD/index.html")" "$WEB:/usr/share/nginx/html/index.html" >/dev/null
dk start "$WEB" >/dev/null

for _ in $(seq 1 50); do
    curl -fsS -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null && break
    sleep 0.2
done

PASS=0
FAIL=0
HTML='text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

# check <name> <path> <accept> <expected content-type> <expect vary: yes|no>
check() {
    local name="$1" path="$2" accept="$3" want_type="$4" want_vary="$5"
    local headers type vary ok=1
    headers="$(curl -sS -D - -o /dev/null -H "Accept: $accept" "http://127.0.0.1:$PORT$path" | tr -d '\r')"
    type="$(printf '%s\n' "$headers" | grep -i '^content-type:' | head -1 | cut -d' ' -f2- || true)"
    vary="$(printf '%s\n' "$headers" | grep -i '^vary:' | cut -d' ' -f2- | tr '\n' ',' || true)"
    [[ "$type" == "$want_type"* ]] || ok=0
    if [[ "$want_vary" == yes ]]; then
        [[ "$vary" == *Accept* ]] || ok=0
    fi
    if (( ok )); then
        PASS=$((PASS + 1)); echo "PASS $name"
    else
        FAIL=$((FAIL + 1)); echo "FAIL $name: content-type='$type' vary='$vary'"
    fi
}

for p in /admin /admin/users /admin/storage /admin/pending /admin/settings /admin/provider-terms; do
    check "page $p is the app shell with Vary" "$p" "$HTML" text/html yes
done
for p in /admin/users /admin/storage; do
    check "fetch $p is API JSON with Vary" "$p" '*/*' application/json yes
done
check "fetch /admin/users with Accept: application/json" /admin/users application/json application/json yes
check "API prefix /admin/users/123 is proxied" /admin/users/123 "$HTML" application/json no
check "API prefix /servers is proxied" /servers '*/*' application/json no
check "/administrator is not an API route" /administrator "$HTML" text/html no
check "/files-page is not an API route" /files-page "$HTML" text/html no
check "SPA route /settings/agents is the app shell" /settings/agents "$HTML" text/html no
# The owner's terminal (docs/box-terminal.md): its page is an SPA route, its REST routes sit under /boxes
check "SPA route /terminal/<box> is the app shell" /terminal/01JABCDEFGHJKMNPQRSTVWXYZ0 "$HTML" text/html no
check "/boxes/<box>/terminal is proxied to the API" /boxes/01JABCDEFGHJKMNPQRSTVWXYZ0/terminal '*/*' application/json no

# body <name> <path> <expected body>: which upstream answered
body() {
    local got
    got="$(curl -sS "http://127.0.0.1:$PORT$2")"
    if [[ "$got" == "$3" ]]; then PASS=$((PASS + 1)); echo "PASS $1"; else FAIL=$((FAIL + 1)); echo "FAIL $1: body='$got'"; fi
}
body "/mcp goes to the mcp service" /mcp '{"stub":"mcp"}'
body "/mcp/health goes to the mcp service" /mcp/health '{"stub":"mcp"}'
body "/servers still goes to the API" /servers '{"stub":"api"}'
check "/mcpx is not the MCP endpoint" /mcpx "$HTML" text/html no

# Request body sizes: nginx refuses a large body on an ordinary route before it reaches its
# disk or the API (413), and lets one through on the routes that take files.
BIG="$TMPD/big.bin"
head -c 3145728 /dev/zero > "$BIG"
status() { curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/octet-stream' --data-binary "@$BIG" "http://127.0.0.1:$PORT$1"; }
size() {
    local got; got="$(status "$2")"
    if [[ "$3" == refused && "$got" == 413 ]] || [[ "$3" == passed && "$got" != 413 ]]; then PASS=$((PASS + 1)); echo "PASS $1"
    else FAIL=$((FAIL + 1)); echo "FAIL $1: status=$got"; fi
}
size "a 3 MiB body to /auth/login is refused by nginx" /auth/login refused
size "a 3 MiB body to /servers is refused by nginx" /servers refused
size "a 3 MiB body to /files/upload reaches the API" /files/upload passed
size "a 3 MiB body to an agent host's images route reaches the API" /agent-hosts/@me/runs/01JABCDEFGHJKMNPQRSTVWXYZ0/images passed
size "a 3 MiB body to a browser preview result reaches the API" /agent-hosts/@me/browser-previews/01JABCDEFGHJKMNPQRSTVWXYZ0/result passed
size "a 3 MiB body to voice transcribe reaches the API" /channels/01JABCDEFGHJKMNPQRSTVWXYZ0/voice/transcribe passed

echo "$PASS passed, $FAIL failed"
(( FAIL == 0 ))
