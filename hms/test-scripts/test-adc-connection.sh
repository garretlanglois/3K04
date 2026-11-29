#!/usr/bin/env bash
#
# Author: Garret Langlois
# Last modified: 2026-10-31
# Purpose: Tests the ZeroMQ link between ADCs and the HMS. Sends messages as
# fake, unregistered ADCs through the proxy and checks the HMS replies
# (NACKs) reach the right ADC.
# Start the proxy (npm run proxy) and the HMS (npm run dev) first.
#
# Usage: ./test-scripts/test-adc-connection.sh [proxy_endpoint]
#   proxy_endpoint defaults to tcp://localhost:5555

set -u

ENDPOINT="${1:-tcp://localhost:5555}"
FAKE_ADC="$(dirname "$0")/fake-adc.mts"

passed=0
failed=0

# send <cabinet id> <body>: prints the HMS reply, fails if none arrives.
send() {
  node "$FAKE_ADC" --endpoint "$ENDPOINT" --cabinet "$1" --body "$2"
}

# check <description> <expected text in reply> <cabinet id> <body>
check() {
  local description=$1 expected=$2 reply
  reply=$(send "$3" "$4" 2>&1)

  if [[ "$reply" == *"$expected"* ]]; then
    echo "PASS  $description"
    passed=$((passed + 1))
  else
    echo "FAIL  $description (expected reply containing $expected)"
    echo "      reply: $reply"
    failed=$((failed + 1))
  fi
}

# Stop early with a clear message if nothing answers.
if ! send ADC-TEST '{"message_id": "test-ping"}' > /dev/null 2>&1; then
  echo "No reply through $ENDPOINT."
  echo "Are the proxy (npm run proxy) and the HMS (npm run dev) running?"
  exit 1
fi

echo "Testing ADC link through $ENDPOINT"
echo

# These cabinets aren't registered, so the HMS rejects their messages
# (HMS-FR-016). tests/storeCabinetData.test.ts covers storing messages from
# a registered cabinet.
check "Message from an unregistered cabinet is rejected" \
  '"error_code":"DATA_ERROR"' ADC-1 '{
    "message_id": "test-status-1",
    "message_type": "STATUS",
    "protocol_version": 1,
    "occurred_at": '"$(date +%s)"',
    "payload": { "mode": "NORMAL" }
  }'

check "Reply names the message it answers" \
  '"reply_to":"test-inventory-1"' ADC-2 '{
    "message_id": "test-inventory-1",
    "message_type": "INVENTORY",
    "protocol_version": 1,
    "occurred_at": '"$(date +%s)"',
    "payload": {
      "drawers": [
        { "drawer_id": "D1", "medication_id": "MED-1", "quantity": 12 }
      ]
    }
  }'

# Two ADCs send at the same time; each must get the reply to its own message.
reply_a=$(mktemp)
reply_b=$(mktemp)
send ADC-A '{"message_id": "test-routing-a"}' > "$reply_a" 2>&1 &
send ADC-B '{"message_id": "test-routing-b"}' > "$reply_b" 2>&1 &
wait
if grep -q '"test-routing-a"' "$reply_a" && grep -q '"test-routing-b"' "$reply_b"; then
  echo "PASS  Replies go back to the ADC that sent each message"
  passed=$((passed + 1))
else
  echo "FAIL  Replies go back to the ADC that sent each message"
  echo "      ADC-A got: $(cat "$reply_a")"
  echo "      ADC-B got: $(cat "$reply_b")"
  failed=$((failed + 1))
fi
rm -f "$reply_a" "$reply_b"

check "Message that isn't JSON gets a MALFORMED NACK" \
  '"error_code":"MALFORMED"' ADC-1 'not json'

echo
echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
