#!/usr/bin/env bash
# End-to-end smoke test against a running deployment (or http://localhost:5173 for local dev).
# Usage: ./scripts/smoke.sh https://dxxxx.cloudfront.net   (macOS or Linux; needs curl and python3, no AWS credentials)
#        SMOKE_EXPIRY=1 ./scripts/smoke.sh <url>   # also waits for a hold to expire (~HoldTtlSeconds + 2 min)
# It creates one test report and hold (cancelled at the end), sends ONE caretaker email, and uses one voice-note quota.
set -euo pipefail
BASE="${1:?usage: smoke.sh <app-url>}"
API="$BASE/api"
pass() { echo "  ✓ $1"; }
fail() { echo "  ✗ $1"; exit 1; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }

# Read the page first, then check it: piping curl into `grep -q` under pipefail can fail at random (grep exits early).
INDEX_HTML="$(curl -fsS "$BASE/" || true)"
[[ "$INDEX_HTML" == *'<div id="root">'* ]] && pass "web app served" || fail "web app not served"
[[ "$(curl -fsS "$API/health" | json 'd["ok"]')" == "True" ]] && pass "API health" || fail "API health"
curl -fsS "$API/health" | json '"  ✓ features: voice=%s bedrock=%s demo=%s" % (d["features"]["voice"], d["features"]["bedrock"], d["features"]["demo"])'
N=$(curl -fsS "$API/shelters" | json 'len(d["shelters"])'); [[ "$N" -gt 0 ]] && pass "shelters loaded ($N)" || fail "no shelters"
SRC=$(curl -fsS "$API/weather" | json 'd["source"]')
[[ "$SRC" == "fallback" ]] && echo "  ! weather source is fallback: Open-Meteo unreachable from Lambda (check logs)" || pass "weather source: $SRC"
PARSER=$(curl -fsS -X POST "$API/intake/parse" -H 'content-type: application/json' -d '{"text":"Ek buzurg aadmi Kashmere Gate ke paas, kambal nahi hai"}' \
  | json '"%s%s" % (d["parser"], (" (fallback: " + d["fallbackReason"] + ")") if d.get("fallbackReason") else "")')
[[ "$PARSER" == bedrock* ]] && pass "intake parsed by Bedrock" || echo "  ! intake parsed by: $PARSER (Bedrock not answering; see DEPLOYMENT.md §0.6)"
OPEN=$(curl -fsS "$API/requests?status=open" | json 'len(d["requests"])'); pass "open requests: $OPEN"
PLAN=$(curl -fsS -X POST "$API/allocations/plan" -H 'content-type: application/json' -d '{}')
echo "$PLAN" | json '"  ✓ plan: critical people left outside: Alaav %d, first come %d (of %d); computed in %.1f ms" % (d["optimal"]["metrics"]["criticalPeopleTotal"]-d["optimal"]["metrics"]["criticalPeopleServed"], d["greedy"]["metrics"]["criticalPeopleTotal"]-d["greedy"]["metrics"]["criticalPeopleServed"], d["optimal"]["metrics"]["criticalPeopleTotal"], d["optimal"]["metrics"]["computeMs"])'

echo "  … hold → DynamoDB Stream → notifier Lambda → SNS"
SHELTER=$(curl -fsS "$API/shelters" | json 'next(s["shelterId"] for s in d["shelters"] if s["available"]["men"] > 0)')
LOC=$(curl -fsS "$API/shelters/$SHELTER" | json '"{\"lat\": %s, \"lng\": %s}" % (d["location"]["lat"], d["location"]["lng"])')
RID=$(curl -fsS -X POST "$API/requests" -H 'content-type: application/json' -H "idempotency-key: smoke-$(date +%s)-$RANDOM" \
  -d "{\"category\":\"men\",\"location\":$LOC,\"landmark\":\"smoke test\",\"reportedBy\":\"smoke.sh\"}" | json 'd["requestId"]')
HOLD=$(curl -fsS -X POST "$API/requests/$RID/hold" -H 'content-type: application/json' -d "{\"shelterId\":\"$SHELTER\"}")
EXPIRES=$(echo "$HOLD" | json 'd["expiresAt"]')
pass "held a bed at $SHELTER for test report $RID (expires $EXPIRES)"
NOTIFIED=""
ON_LAMBDA=$(curl -fsS -D - -o /dev/null "$API/health" | grep -ci '^x-alaav-runtime: aws-lambda' || true)
for _ in $(seq 1 15); do
  [[ "$ON_LAMBDA" == "0" ]] && break
  NOTIFIED=$(curl -fsS "$API/events?limit=100" | json '",".join(e["type"] for e in d["events"] if e.get("requestId") == "'"$RID"'")')
  [[ "$NOTIFIED" == *CARETAKER_* ]] && break
  sleep 2
done
if [[ "$NOTIFIED" == *CARETAKER_NOTIFIED* ]]; then pass "notifier published to SNS (check the caretaker inbox for exactly one email)"
elif [[ "$NOTIFIED" == *CARETAKER_NOT_NOTIFIED* ]]; then echo "  ! notifier ran but the hourly email cap is reached"
elif [[ "$ON_LAMBDA" == "0" ]]; then echo "  - skipped notifier check (not running on AWS Lambda)"
else fail "no notification within 30 s: check the notifier logs and the Streams event source mapping"; fi

if [[ "$(curl -fsS "$API/health" | json 'd["features"]["voice"]')" == "True" ]]; then
  echo "  … voice upload size limit (S3 presigned POST)"
  UP=$(curl -fsS -X POST "$API/intake/voice" -H 'content-type: application/json' -d '{"contentType":"audio/webm"}')
  ARGS=$(echo "$UP" | python3 -c "import sys,json,shlex; d=json.load(sys.stdin); print(' '.join('--form-string ' + shlex.quote(k + '=' + v) for k, v in d['upload']['fields'].items()) + ' ' + shlex.quote(d['upload']['url']))")
  head -c 2100000 /dev/urandom > /tmp/alaav-big.webm
  CODE=$(eval curl -s -o /tmp/alaav-up.out -w '%{http_code}' $ARGS -F file=@/tmp/alaav-big.webm)
  rm -f /tmp/alaav-big.webm
  [[ "$CODE" == "400" ]] && grep -q EntityTooLarge /tmp/alaav-up.out && pass "S3 rejected a 2.1 MB upload (EntityTooLarge)" \
    || fail "oversize upload returned $CODE: $(head -c 300 /tmp/alaav-up.out)"
fi

echo "  … race: 40 parallel holds on a 5-bed sandbox shelter"
RACE=$(curl -fsS -X POST "$API/demo/race" -H 'content-type: application/json' -d '{"beds":5}' | json 'd["shelterId"]')
codes=$(for i in $(seq 1 40); do curl -s -o /dev/null -w '%{http_code}\n' -X POST "$API/shelters/$RACE/holds" \
  -H 'content-type: application/json' -d "{\"category\":\"men\",\"requestId\":\"smoke-$i\",\"idempotencyKey\":\"smoke-$RACE-$i\"}" & done; wait)
WON=$(echo "$codes" | grep -c '^201$' || true); LOST=$(echo "$codes" | grep -c '^409$' || true)
OTHER=$(echo "$codes" | grep -vcE '^(201|409)$' || true)
[[ "$OTHER" != "0" ]] && echo "  ! $OTHER requests got other codes ($(echo "$codes" | grep -vE '^(201|409)$' | sort | uniq -c | tr '\n' ' ')): throttling or a low Lambda concurrency limit"

AVAIL=$(curl -fsS "$API/shelters/$RACE" | json 'd["available"]["men"]')
curl -fsS -X DELETE "$API/demo/race/$RACE" >/dev/null
[[ "$WON" == "5" && "$AVAIL" == "0" ]] && pass "exactly 5 won, $LOST rejected, available=0" || fail "race: won=$WON lost=$LOST available=$AVAIL"
if [[ "${SMOKE_EXPIRY:-0}" == "1" ]]; then
  WAIT=$(python3 -c "import datetime as t; e=t.datetime.fromisoformat('$EXPIRES'.replace('Z','+00:00')); print(max(0,int((e-t.datetime.now(t.timezone.utc)).total_seconds()))+90)")
  echo "  … waiting ${WAIT}s for the hold to expire and the sweeper to run"
  sleep "$WAIT"
  ST=$(curl -fsS "$API/requests/$RID" | json 'd["status"]')
  HOLDS=$(curl -fsS "$API/shelters/$SHELTER" | json 'sum(1 for h in d["holds"].values() if h["requestId"] == "'"$RID"'")')
  [[ "$ST" == "open" && "$HOLDS" == "0" ]] && pass "expired hold: bed returned and report reopened" || fail "expiry: status=$ST holds=$HOLDS"
fi
curl -fsS -X POST "$API/requests/$RID/cancel" >/dev/null && pass "test report cancelled (its bed, if still held, returned)"
echo "Smoke test passed."
