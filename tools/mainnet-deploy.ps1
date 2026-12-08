# Wardlatch mainnet deploy, start to finish. You run it; it uses the key in chain\.env and nothing else.
#   powershell -ExecutionPolicy Bypass -File tools\mainnet-deploy.ps1
# Steps: unit tests -> preflight (no transactions) -> you type DEPLOY -> deploy (resumes after an RPC error)
#        -> read-back checks -> source verification on Blockscout -> production site config -> wardlatch-site.zip
# Everything is logged to logs\mainnet-deploy-<time>.log.
# -Rehearsal runs the same flow against the local mainnet fork (launch "wardlatch-chain"), with no .env needed.
param([switch]$Rehearsal, [string]$Confirm = "")
$ErrorActionPreference = "Continue"
$net = "mainnet"; $record = "4663.json"
if ($Rehearsal) { $net = "local"; $record = "rehearsal-4663.json"; $env:WARD_REHEARSAL = "1" }
$root = Split-Path -Parent $PSScriptRoot
$chain = "$root\chain"
New-Item -ItemType Directory -Force "$root\logs" | Out-Null
$log = "$root\logs\mainnet-deploy-$(Get-Date -Format yyyyMMdd-HHmmss).log"
function Write-Log($m) { $line = "$(Get-Date -Format o)  $m"; Add-Content -Path $log -Value $line -Encoding utf8; Write-Host $line }
function Invoke-Step($title, $exe, [string[]]$argv) {
  Write-Log "== $title"
  & $exe @argv 2>&1 | Tee-Object -FilePath $log -Append | Out-Host
  return $LASTEXITCODE
}
$npx = "C:\Program Files\nodejs\npx.cmd"
if (-not (Test-Path $npx)) { $npx = "npx.cmd" }
Set-Location $chain

if (-not $Rehearsal -and -not (Test-Path "$chain\.env")) {
  Write-Log "chain\.env is missing. Copy chain\.env.example to chain\.env and fill it in first."
  exit 1
}

# 1. tests
if ((Invoke-Step "unit tests" $npx @("hardhat", "test", "test/lms.test.js", "test/vault.test.js")) -ne 0) { Write-Log "STOP: tests failed. Nothing was sent."; exit 1 }

# 2. preflight
if ((Invoke-Step "preflight (no transactions)" $npx @("hardhat", "run", "scripts/preflight.js", "--network", $net)) -ne 0) {
  Write-Log "STOP: preflight says NOT READY. Fix the FIX lines above. Nothing was sent."; exit 1
}

# 3. confirm
Write-Host ""
if ($Rehearsal) { Write-Host "REHEARSAL on the local fork: nothing goes to mainnet." -ForegroundColor Cyan }
else { Write-Host "This deploys Wardlatch to Robinhood Chain MAINNET from the deployer in chain\.env." -ForegroundColor Yellow }
if ($Rehearsal) { $answer = "DEPLOY" } elseif ($Confirm -ne "") { $answer = $Confirm } else { $answer = Read-Host "Type DEPLOY to continue (anything else cancels)" }
if ($answer -ne "DEPLOY") { Write-Log "cancelled by user. Nothing was sent."; exit 0 }

# 4. deploy, retried: deploy.js resumes from deployments\4663.partial.json after an RPC error
$deployed = $false
for ($i = 1; $i -le 4 -and -not $deployed; $i++) {
  if ((Invoke-Step "deploy (attempt $i)" $npx @("hardhat", "run", "scripts/deploy.js", "--network", $net)) -eq 0 -and (Test-Path "$chain\deployments\$record")) { $deployed = $true; break }
  Write-Log "deploy attempt $i did not finish; waiting 20 s, then resuming"
  Start-Sleep -Seconds 20
}
if (-not $deployed) { Write-Log "STOP: deploy did not finish after 4 attempts. Run this script again later: it resumes, nothing is deployed twice."; exit 1 }

# 5. read-back checks
if ((Invoke-Step "read-back checks" $npx @("hardhat", "run", "scripts/check-deploy.js", "--network", $net)) -ne 0) { Write-Log "WARNING: a read-back check failed. Do not announce yet; read the log first." }

if ($Rehearsal) { Write-Log "REHEARSAL DONE (source verification, site config and zip are mainnet-only). Log: $log"; exit 0 }

# 6. verify source (safe to repeat)
Invoke-Step "verify source on Blockscout" $npx @("hardhat", "run", "scripts/verify.js", "--network", $net) | Out-Null
Invoke-Step "verify source on Sourcify (Blockscout reads it; works when Blockscout blocks scripts)" "node" @("scripts/sourcify-verify.js") | Out-Null

# 7. site config + zip
Invoke-Step "production site config" "node" @("scripts/export-abi.js") | Out-Null
Invoke-Step "production site config" "node" @("scripts/write-config.js", "--prod") | Out-Null
Invoke-Step "site zip" "python" @("$root\tools\make_zip.py") | Out-Null

Write-Log "DONE. Addresses: chain\deployments\4663.json. Upload wardlatch-site.zip to the Cloudflare Pages project. Log: $log"
