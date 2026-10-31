#!/usr/bin/env bash
#
# Author: Garret Langlois
# Last modified: 2026-10-31
# Purpose: Sends test requests to the ADC message endpoint and checks the
# response codes. Start the dev server first (npm run dev).
#
# Usage: ./test-scripts/test-adc-endpoint.sh [base_url]
#   base_url defaults to http://localhost:3000

set -u

BASE_URL="${1:-http://localhost:3000}"
ENDPOINT="$BASE_URL/api/adc/messages"

passed=0
failed=0

# check <description> <expected status> <curl args...>
check() {
  local description=$1
  local expected=$2
  shift 2

  local response status body
  response=$(curl -s -w $'\n%{http_code}' "$@" "$ENDPOINT")
  status=${response##*$'\n'}
  body=${response%$'\n'*}

  if [ "$status" = "$expected" ]; then
    echo "PASS  $description ($status)"
    passed=$((passed + 1))
  else
    echo "FAIL  $description (expected $expected, got $status)"
    echo "      response: $body"
    failed=$((failed + 1))
  fi
}

# Stop early with a clear message if the server isn't running.
if ! curl -s -o /dev/null "$BASE_URL"; then
  echo "Can't reach $BASE_URL. Is the dev server running?"
  exit 1
fi

echo "Testing $ENDPOINT"
echo

check "Valid status message is accepted" 202 \
  -X POST -H "Content-Type: application/json" \
  -d '{
    "message_id": "test-status-1",
    "cabinet_id": "ADC-1",
    "message_type": "STATUS",
    "protocol_version": 1,
    "occurred_at": '"$(date +%s)"',
    "payload": { "mode": "NORMAL" }
  }'

check "Valid inventory message is accepted" 202 \
  -X POST -H "Content-Type: application/json" \
  -d '{
    "message_id": "test-inventory-1",
    "cabinet_id": "ADC-2",
    "message_type": "INVENTORY",
    "protocol_version": 1,
    "occurred_at": '"$(date +%s)"',
    "payload": {
      "drawers": [
        { "drawer_id": "D1", "medication_id": "MED-1", "quantity": 12 }
      ]
    }
  }'

check "Body that isn't JSON is rejected" 400 \
  -X POST -H "Content-Type: application/json" \
  -d 'not json'

check "Empty body is rejected" 400 \
  -X POST -H "Content-Type: application/json"

check "GET is not allowed" 405 \
  -X GET

echo
echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
