#!/usr/bin/env bash
# Staging rehearsal: runs the production API image + Nginx proxy config + new frontend
# in TEMPORARY containers (no published ports), verifies end-to-end, then removes them.
# Live yatchbeast-web is NOT touched.
set -uo pipefail

API_NAME=yb-api-staging
WEB_NAME=yb-web-staging
PASS_ADMIN="${1:?admin password required}"

cleanup() {
  docker rm -f "$WEB_NAME" "$API_NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

echo "=== START STAGING API (alias yatchbeast-api on yatchbeast-internal) ==="
docker run -d --name "$API_NAME" \
  --network yatchbeast-internal --network-alias yatchbeast-api \
  --env-file /opt/applications/yatchbeast/.env \
  -e NODE_ENV=production -e PORT=3000 -e HOST=0.0.0.0 \
  -e APP_ORIGIN=https://yatchbeast.store \
  -e CORS_ORIGINS=https://yatchbeast.store,https://www.yatchbeast.store \
  -e TRUST_PROXY=true -e COOKIE_SECURE=true \
  -e UPLOAD_DIR=/app/uploads -e PUBLIC_UPLOAD_BASE_URL=/uploads \
  -v /srv/app-data/yatchbeast/uploads:/app/uploads \
  --security-opt no-new-privileges:true \
  --memory 384m --cpus 0.5 \
  yatchbeast-api:1.0.0 >/dev/null
docker network connect db-network "$API_NAME"

echo "=== START STAGING WEB (nginx + new dist + proxy conf) ==="
docker run -d --name "$WEB_NAME" \
  --network yatchbeast-internal \
  -v /srv/app-data/yatchbeast/frontend-preview/dist:/usr/share/nginx/html:ro \
  -v /srv/app-data/yatchbeast/nginx/default.conf:/etc/nginx/conf.d/default.conf:ro \
  --security-opt no-new-privileges:true \
  --memory 64m --cpus 0.25 \
  nginx:alpine >/dev/null

echo "=== WAIT FOR API HEALTHCHECK ==="
for i in $(seq 1 30); do
  st=$(docker inspect -f '{{.State.Health.Status}}' "$API_NAME" 2>/dev/null)
  [ "$st" = "healthy" ] && break
  sleep 2
done
echo "API health status: $st"
[ "$st" = "healthy" ] || { docker logs --tail 40 "$API_NAME"; exit 1; }

WEB_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "yatchbeast-internal").IPAddress}}' "$WEB_NAME")
BASE="http://$WEB_IP"
PASS=0; FAIL=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1 ($3)"; PASS=$((PASS+1)); else echo "FAIL  $1 (expected $2, got $3)"; FAIL=$((FAIL+1)); fi; }

check "Static homepage via nginx"          200 "$(curl -s -o /dev/null -w '%{http_code}' $BASE/)"
check "Static vessel detail page"          200 "$(curl -s -o /dev/null -w '%{http_code}' $BASE/fleet/azimut-s7/)"
check "Admin console page"                 200 "$(curl -s -o /dev/null -w '%{http_code}' $BASE/admin/)"
check "Catalog image served"               200 "$(curl -s -o /dev/null -w '%{http_code}' $BASE/catalog/azimut-s7/1.webp)"
check "API health via /api proxy"          200 "$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/health)"

TOTAL=$(curl -s "$BASE/api/v1/yachts?pageSize=1" | python3 -c 'import sys,json;print(json.load(sys.stdin)["meta"]["total"])')
check "Yachts served from PostgreSQL"      50 "$TOTAL"

S=$(date -u -d '+21 days' +%F); E=$(date -u -d '+24 days' +%F)
QT=$(curl -s "$BASE/api/v1/pricing/quote?yacht=azimut-s7&startDate=$S&endDate=$E&adults=4&children=0&charterStyle=OVERNIGHT" | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["baseRateCents"])')
check "Backend quote: Azimut S7 3-day base" 2400000 "$QT"

check "Admin dashboard blocked w/o session" 401 "$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/admin/dashboard)"
check "Customer data not public"            404 "$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/v1/customers)"
check "Card data rejected on booking"       400 "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"cardNumber":"4242424242424242"}' $BASE/api/v1/bookings)"

LOGIN_HDRS=$(mktemp); LOGIN_BODY=$(mktemp)
curl -s -D "$LOGIN_HDRS" -o "$LOGIN_BODY" -X POST -H 'Content-Type: application/json' \
  -d "{\"identifier\":\"admin\",\"password\":\"$PASS_ADMIN\"}" $BASE/api/v1/auth/login
COOKIE=$(grep -i '^set-cookie: yb_admin_session=' "$LOGIN_HDRS" | sed -E 's/^[Ss]et-[Cc]ookie: (yb_admin_session=[^;]+).*/\1/' | tr -d '\r')
grep -i '^set-cookie: yb_admin_session=' "$LOGIN_HDRS" | grep -qi 'HttpOnly' && grep -i '^set-cookie: yb_admin_session=' "$LOGIN_HDRS" | grep -qi 'Secure' && HC=yes || HC=no
check "Admin login cookie HttpOnly+Secure" yes "$HC"
CSRF=$(python3 -c 'import sys,json;print(json.load(open(sys.argv[1]))["data"]["csrfToken"])' "$LOGIN_BODY")
rm -f "$LOGIN_HDRS" "$LOGIN_BODY"

check "Admin dashboard with session"        200 "$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $COOKIE" $BASE/api/v1/admin/dashboard)"
check "Mutation blocked without CSRF"       403 "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' -d '{}' $BASE/api/v1/admin/pricing)"

# Upload round-trip through nginx -> api -> persistent volume (no yacht attachment)
TMPIMG=$(mktemp --suffix=.png)
python3 - "$TMPIMG" <<'PY'
import sys, zlib, struct
w, h = 64, 48
raw = b''.join(b'\x00' + b'\x10\x24\x3b' * w for _ in range(h))
def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')
open(sys.argv[1], 'wb').write(png)
PY
UP=$(curl -s -X POST -H "Cookie: $COOKIE" -H "x-csrf-token: $CSRF" -F "file=@$TMPIMG;type=image/png" $BASE/api/v1/admin/uploads)
rm -f "$TMPIMG"
UPURL=$(echo "$UP" | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["url"])' 2>/dev/null)
UPKEY=$(echo "$UP" | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["storageKey"])' 2>/dev/null)
check "Upload optimized + served via /uploads" 200 "$(curl -s -o /dev/null -w '%{http_code}' $BASE$UPURL)"
[ -n "$UPKEY" ] && [ -f "/srv/app-data/yatchbeast/uploads/$UPKEY" ] && PERS=yes || PERS=no
check "Upload persisted on host volume"     yes "$PERS"
[ -n "$UPKEY" ] && rm -f "/srv/app-data/yatchbeast/uploads/$UPKEY"

check "Logout"                              200 "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Cookie: $COOKIE" -H "x-csrf-token: $CSRF" $BASE/api/v1/auth/logout)"
check "Session revoked after logout"        401 "$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $COOKIE" $BASE/api/v1/admin/dashboard)"

PORTS=$(docker port "$API_NAME" | wc -l)
check "API publishes no host ports"         0 "$PORTS"
USERID=$(docker exec "$API_NAME" id -u)
check "API runs as non-root (uid 1000)"     1000 "$USERID"

echo "=== API LOG SECRET LEAK CHECK ==="
if docker logs "$API_NAME" 2>&1 | grep -qiE "$PASS_ADMIN|DATABASE_PASSWORD|postgresql://"; then
  echo "FAIL  secrets found in API logs"; FAIL=$((FAIL+1))
else
  echo "PASS  no secrets in API logs"; PASS=$((PASS+1))
fi

echo "=== RESULT: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
