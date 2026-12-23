$ErrorActionPreference = "Stop"
$baseUrl = "http://localhost:3000"

Write-Host "1. Checking API health and readiness..."
Invoke-RestMethod -Uri "$baseUrl/health" | ConvertTo-Json -Compress
Invoke-RestMethod -Uri "$baseUrl/ready" | ConvertTo-Json -Compress

Write-Host "2. Registering or reusing document-review v1 definition..."
$defs = Invoke-RestMethod -Uri "$baseUrl/api/workflow-definitions?name=document-review"
if ($defs.data.Count -gt 0) {
  $defId = $defs.data[0].id
} else {
  $body = Get-Content -Raw "examples/document-review.json"
  $def = Invoke-RestMethod -Method Post -Uri "$baseUrl/api/workflow-definitions" -ContentType "application/json" -Body $body
  $defId = $def.data.id
}

Write-Host "3. Starting workflow run..."
$key = "demo-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
$run = Invoke-RestMethod -Method Post -Uri "$baseUrl/api/workflows" `
  -Headers @{ "Idempotency-Key" = $key } `
  -ContentType "application/json" `
  -Body "{`"definitionId`":`"$defId`",`"input`":{`"documentId`":`"invoice-2026-01`",`"submittedBy`":`"anubhavshakya543@gmail.com`"}}"

$wfId = $run.data.id
Write-Host "Started workflow: $wfId"
Start-Sleep -Seconds 2

Write-Host "4. Final workflow status and events:"
Invoke-RestMethod -Uri "$baseUrl/api/workflows/$wfId" | ConvertTo-Json -Depth 6
Invoke-RestMethod -Uri "$baseUrl/api/workflows/$wfId/events?limit=50" | ConvertTo-Json -Depth 5
