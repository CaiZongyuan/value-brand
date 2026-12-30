[CmdletBinding()]
param(
  [switch]$Upload,
  [securestring]$StorePassword
)

$ErrorActionPreference = 'Stop'
$android = Join-Path $PSScriptRoot 'android-secrets.ps1'
$desktop = Join-Path $PSScriptRoot 'desktop-key.mjs'
$store = Join-Path $env:USERPROFILE '.android/vivian-release.p12'
$desktopFile = Join-Path $env:USERPROFILE '.config/value-brand/CaiZongyuan_value-brand/desktop-update.pem'

function Invoke-DesktopKey([string]$mode) {
  & node $desktop $mode
  if ($LASTEXITCODE -ne 0) { throw "Desktop key setup failed: $mode" }
}

Push-Location (Join-Path $PSScriptRoot '../..')
try {
  $repo = & gh repo view --json nameWithOwner --jq '.nameWithOwner'
  if ($LASTEXITCODE -ne 0 -or $repo -ne 'CaiZongyuan/value-brand' -or ($env:VALUE_BRAND_PRODUCT -and $env:VALUE_BRAND_PRODUCT -ne 'vivian')) {
    throw 'Run in the Vivian repository with GitHub CLI authenticated.'
  }
  $vars = & gh variable list --repo $repo --json name --jq '.[].name'
  if ($LASTEXITCODE -ne 0) { throw 'Cannot check the existing signing identities.' }
  $needAndroid = !(Test-Path -LiteralPath $store)
  $needDesktop = !(Test-Path -LiteralPath $desktopFile)
  if ($needAndroid -and ($Upload -or $vars -contains 'ANDROID_CERT_SHA256')) { throw "Restore the Android keystore at $store" }
  if ($needDesktop -and ($Upload -or $vars -contains 'DESKTOP_UPDATE_PUBLIC_KEY')) { throw "Restore the desktop key at $desktopFile" }
  if (!$StorePassword) { $StorePassword = Read-Host 'Android keystore password (at least 16 characters for a new key)' -AsSecureString }
  if ($needAndroid) { & $android -Create -Keystore $store -StorePassword $StorePassword }
  if ($needDesktop) { Invoke-DesktopKey '--create' }
  & $android -Preview -Keystore $store -StorePassword $StorePassword
  Invoke-DesktopKey '--preview'
  if ($Upload) {
    & $android -Upload -Keystore $store -StorePassword $StorePassword
    Invoke-DesktopKey '--upload'
  } else {
    Write-Output "Back up $store and $desktopFile, then run this script with -Upload."
  }
} finally {
  Pop-Location
}
