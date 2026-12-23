#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"

echo "1. Health & Readiness checks"
curl -sS "$BASE_URL/health" | jq .
curl -sS "$BASE_URL/ready" | jq .

echo "2. Create workflow definition from examples/document-review.json"
DEF_RESPONSE=$(curl -sS -X POST "$BASE_URL/api/workflow-definitions" \
  -H "Content-Type: application/json" \
  -d @examples/document-review.json)
echo "$DEF_RESPONSE" | jq .
DEF_ID=$(echo "$DEF_RESPONSE" | jq -r '.data.id')

echo "3. Start workflow run with Idempotency-Key"
RUN_RESPONSE=$(curl -sS -X POST "$BASE_URL/api/workflows" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-doc-001" \
  -d "{\"definitionId\":\"$DEF_ID\",\"input\":{\"documentId\":\"invoice-2026-01\",\"submittedBy\":\"anubhavshakya543@gmail.com\"}}")
echo "$RUN_RESPONSE" | jq .
WORKFLOW_ID=$(echo "$RUN_RESPONSE" | jq -r '.data.id')

echo "4. Wait 2 seconds for worker execution and inspect run, tasks, and events"
sleep 2
curl -sS "$BASE_URL/api/workflows/$WORKFLOW_ID" | jq .
curl -sS "$BASE_URL/api/workflows/$WORKFLOW_ID/tasks" | jq .
curl -sS "$BASE_URL/api/workflows/$WORKFLOW_ID/events" | jq .
