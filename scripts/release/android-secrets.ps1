[CmdletBinding(DefaultParameterSetName='Verify')]
param(
  [Parameter(Mandatory,ParameterSetName='Create')][switch]$Create,
  [Parameter(Mandatory,ParameterSetName='Preview')][switch]$Preview,
  [Parameter(Mandatory,ParameterSetName='Upload')][switch]$Upload,
  [string]$Keystore = (Join-Path $env:USERPROFILE '.android/vivian-release.p12'),
  [ValidatePattern('^[A-Za-z0-9_.-]+$')][string]$Alias = 'vivian',
  [securestring]$StorePassword,
  [securestring]$KeyPassword
)
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Keystore)
if ($path.StartsWith($repoRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Keep the private signing file outside the Git checkout.'
}
if ($Create -and (Test-Path -LiteralPath $path)) { throw 'Signing file already exists. Use Verify or Upload.' }
if (!$Create -and !(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Signing file not found.' }
if ($path -match 'debug[.]keystore$' -or $Alias -eq 'androiddebugkey') { throw 'Use a release identity.' }
$keytool = (Get-Command keytool -CommandType Application).Source
if (!$StorePassword) { $StorePassword = Read-Host 'Keystore password' -AsSecureString }
if ($Create) {
  if ($StorePassword.Length -lt 16) { throw 'Choose at least 16 characters for the new signing file.' }
  if ($KeyPassword) { throw 'A new PKCS12 uses the same store and key password.' }
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
}
if (!$KeyPassword) { $KeyPassword = $StorePassword }
$publicCert = [IO.Path]::GetTempFileName()
$csr = [IO.Path]::GetTempFileName()
try {
  $env:VB_ANDROID_SETUP_STORE = [pscredential]::new('store',$StorePassword).GetNetworkCredential().Password
  $env:VB_ANDROID_SETUP_KEY = [pscredential]::new('key',$KeyPassword).GetNetworkCredential().Password
  $options = @('-keystore',$path,'-alias',$Alias,'-storepass:env','VB_ANDROID_SETUP_STORE')
  if ($Create) {
    & $keytool -genkeypair @options -storetype PKCS12 -keyalg RSA -keysize 3072 -validity 10950 -dname 'CN=Vivian Android Release'
    if ($LASTEXITCODE -ne 0) { throw 'Could not create signing identity.' }
  }
  & $keytool -certreq @options -keypass:env VB_ANDROID_SETUP_KEY -file $csr
  if ($LASTEXITCODE -ne 0) { throw 'Check the private key, alias and passwords.' }
  & $keytool -exportcert @options -file $publicCert
  if ($LASTEXITCODE -ne 0) { throw 'Unable to export public certificate.' }
  $fingerprint = (Get-FileHash -Algorithm SHA256 -LiteralPath $publicCert).Hash
  $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($publicCert)
  if ($cert.Subject -match 'CN=Android Debug' -or $cert.NotAfter -lt (Get-Date)) { throw 'Debug or expired certificate.' }
  Write-Output "Keystore: $path"
  Write-Output "ANDROID_CERT_SHA256=$fingerprint"
} finally {
  Remove-Item Env:VB_ANDROID_SETUP_STORE, Env:VB_ANDROID_SETUP_KEY -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $publicCert, $csr -Force
}
if (!$Upload -and !$Preview) { return }
$product = Get-Content -LiteralPath (Join-Path $repoRoot 'products/vivian.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$repository = $product.repository
if ($repository -ne 'CaiZongyuan/value-brand' -or ($env:VALUE_BRAND_PRODUCT -and $env:VALUE_BRAND_PRODUCT -ne 'vivian')) {
  throw 'This helper configures only the original Vivian signing identity.'
}
$gh = (Get-Command gh -CommandType Application).Source
$source = & $gh repo view --json nameWithOwner --jq '.nameWithOwner'
if ($LASTEXITCODE -ne 0 -or $source -ne $repository) { throw 'Run from the Vivian repository.' }
$variables = & $gh variable list --repo $repository --json name,value
if ($LASTEXITCODE -ne 0) { throw 'Cannot read the target repository variables.' }
$previous = ($variables | ConvertFrom-Json) | Where-Object name -eq 'ANDROID_CERT_SHA256'
if ($previous -and $previous.value.Replace(':','') -ne $fingerprint) { throw 'Existing publishing certificate differs. Use the original keystore.' }

function Set-VivianSecret([string]$name, [string]$value) {
  $start = [Diagnostics.ProcessStartInfo]::new($gh, "secret set $name --repo $repository")
  $start.UseShellExecute = $false
  $start.RedirectStandardInput = $true
  if ($Preview) {
    $start.Arguments += ' --no-store'
    $start.RedirectStandardOutput = $true
  }
  $process = [Diagnostics.Process]::Start($start)
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($value)
    $process.StandardInput.BaseStream.Write($bytes,0,$bytes.Length)
    $process.StandardInput.Close()
    if ($Preview) { [void]$process.StandardOutput.ReadToEnd() }
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw "Failed to set $name. Rerun with the same keystore." }
  } finally { $process.Dispose() }
}
Set-VivianSecret ANDROID_KEYSTORE_BASE64 ([Convert]::ToBase64String([IO.File]::ReadAllBytes($path)))
Set-VivianSecret ANDROID_KEYSTORE_PASSWORD ([pscredential]::new('store',$StorePassword).GetNetworkCredential().Password)
Set-VivianSecret ANDROID_KEY_ALIAS $Alias
Set-VivianSecret ANDROID_KEY_PASSWORD ([pscredential]::new('key',$KeyPassword).GetNetworkCredential().Password)
if ($Preview) {
  Write-Output "Verified local encryption for $repository using gh --no-store."
  return
}
& $gh variable set ANDROID_CERT_SHA256 --repo $repository --body $fingerprint
if ($LASTEXITCODE -ne 0) { throw 'Could not set the certificate fingerprint. Rerun with the same keystore.' }
Write-Output "Configured Android signing in $repository."
