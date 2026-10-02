#!/usr/bin/env bash
# Raqimo API smoke test.
#
# Read-only checks run with no credentials (health, docs, guard/envelope, public
# 404s). The full authed flow (home, create invoice, share, public-open, payment,
# PDF bytes, AI) runs only when you pass a token + business id, and ONLY against a
# non-production environment — it writes data.
#
# Usage:
#   BASE_URL=https://<preview>/api/v1 ./scripts/smoke.sh                 # read-only
#   BASE_URL=... TOKEN=<supabase_jwt> BUSINESS_ID=<uuid> MUTATE=1 \
#     ./scripts/smoke.sh                                                 # full flow
#
# NEVER run the mutating flow against the production database.
set -uo pipefail

BASE_URL="${BASE_URL:-http://localhost:3001/api/v1}"
TOKEN="${TOKEN:-}"
BUSINESS_ID="${BUSINESS_ID:-}"
MUTATE="${MUTATE:-0}"
pass=0; fail=0
GREEN='\033[0;32m'; RED='\033[0;31m'; NC='\033[0m'

check() { # name expected-code method path [data]
  local name="$1" exp="$2" method="$3" path="$4" data="${5:-}"
  local args=(-s -m 30 -o /tmp/smoke_body -w '%{http_code}' -X "$method" "$BASE_URL$path")
  [[ -n "$TOKEN" ]] && args+=(-H "authorization: Bearer $TOKEN")
  [[ -n "$BUSINESS_ID" ]] && args+=(-H "x-business-id: $BUSINESS_ID")
  [[ -n "$data" ]] && args+=(-H "content-type: application/json" -d "$data")
  local code; code="$(curl "${args[@]}")"
  if [[ "$code" == "$exp" ]]; then
    printf "${GREEN}✓${NC} %-48s %s\n" "$name" "$code"; ((pass++))
  else
    printf "${RED}✗${NC} %-48s got %s want %s\n" "$name" "$code" "$exp"; ((fail++))
    head -c 300 /tmp/smoke_body; echo
  fi
}

echo "== Raqimo smoke :: $BASE_URL =="

# --- No-credentials checks (safe anywhere) ---
check "health 200 + db ok"            200 GET  "/health"
grep -q '"database":"reachable"' /tmp/smoke_body || { echo "  ! health says DB not reachable"; ((fail++)); }
check "swagger docs reachable"        200 GET  "/docs"
check "protected route → 401"         401 GET  "/reports/home"
check "public invoice bogus → 404"    404 GET  "/public/invoices/not-a-real-token"
check "public PDF bogus → 404 not 500" 404 GET "/public/invoices/not-a-real-token/pdf"

# --- Authed, mutating flow (non-prod only) ---
if [[ "$MUTATE" == "1" && -n "$TOKEN" && -n "$BUSINESS_ID" ]]; then
  echo "-- authed flow (writes data; ensure this is NOT production) --"
  check "authed home 200"             200 GET  "/reports/home"
  # create a draft invoice
  inv_code="$(curl -s -m 30 -o /tmp/smoke_inv -w '%{http_code}' -X POST "$BASE_URL/invoices" \
    -H "authorization: Bearer $TOKEN" -H "x-business-id: $BUSINESS_ID" -H 'content-type: application/json' \
    -d '{"items":[{"description":"Smoke item","quantity":1,"unitPrice":100}],"currency":"EGP"}')"
  if [[ "$inv_code" == "201" || "$inv_code" == "200" ]]; then
    printf "${GREEN}✓${NC} %-48s %s\n" "create invoice" "$inv_code"; ((pass++))
    inv_id="$(grep -o '"id":"[^"]*"' /tmp/smoke_inv | head -1 | cut -d'"' -f4)"
    share_token="$(curl -s -m 30 -X POST "$BASE_URL/invoices/$inv_id/share" \
      -H "authorization: Bearer $TOKEN" -H "x-business-id: $BUSINESS_ID" | grep -o '"share_token":"[^"]*"' | cut -d'"' -f4)"
    [[ -n "$share_token" ]] && check "public open (tracked once)" 200 GET "/public/invoices/$share_token"
    # PDF must return %PDF bytes
    pdf_hdr="$(curl -s -m 60 "$BASE_URL/invoices/$inv_id/pdf" -H "authorization: Bearer $TOKEN" -H "x-business-id: $BUSINESS_ID" | head -c 4)"
    if [[ "$pdf_hdr" == "%PDF" ]]; then printf "${GREEN}✓${NC} %-48s %s\n" "invoice PDF is valid %PDF" "$pdf_hdr"; ((pass++)); else printf "${RED}✗${NC} invoice PDF invalid (got '%s')\n" "$pdf_hdr"; ((fail++)); fi
    check "record payment (no overpay)" 201 POST "/payments" "{\"invoiceId\":\"$inv_id\",\"amount\":100,\"method\":\"cash\"}"
  else
    printf "${RED}✗${NC} create invoice got %s\n" "$inv_code"; ((fail++)); head -c 300 /tmp/smoke_inv; echo
  fi
  check "AI status 200"               200 GET  "/ai/status"
fi

echo "== $pass passed, $fail failed =="
[[ "$fail" == "0" ]]
