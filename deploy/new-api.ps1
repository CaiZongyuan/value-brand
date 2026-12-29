[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$')][string]$Server,
  [ValidateRange(1024,65535)][int]$Port = 13000,
  [switch]$SyncModels,
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,255}$')][string]$DefaultModel
)
$ErrorActionPreference = 'Stop'
$ssh = (Get-Command ssh.exe -CommandType Application).Source
$options = @('-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10')
if ($SyncModels -or $DefaultModel) {
  & $ssh @options $Server "cd vivian-server && bash deploy/vivian.sh sync-models $DefaultModel"
  if ($LASTEXITCODE -ne 0) { throw 'Model synchronization failed.' }
  return
}

# Resolve the current container on each launch. Docker can reassign addresses during upgrades.
$remote = 'docker inspect -f ''{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'' vivian-$(cat .local/share/vivian/project)-new-api-1'
$address = & $ssh @options $Server $remote
if ($LASTEXITCODE -ne 0 -or $address -notmatch '^(10[.]|172[.](1[6-9]|2[0-9]|3[01])[.]|192[.]168[.])' -or
    ![Net.IPAddress]::TryParse($address, [ref]([Net.IPAddress]::Any))) {
  throw 'Expected a running New API container with a private bridge address.'
}
$forward = "127.0.0.1:${Port}:${address}:3000"
$arguments = $options + @('-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=45', '-L', $forward, $Server)
$session = Start-Process -FilePath $ssh -ArgumentList $arguments -WindowStyle Hidden -PassThru
$url = "http://127.0.0.1:$Port"
try {
  for ($attempt=0; $attempt -lt 15; $attempt++) {
    Start-Sleep -Milliseconds 500
    if ($session.HasExited) { throw 'SSH exited. Check the host and whether the local port is already in use.' }
    try { $status = Invoke-RestMethod -Uri "$url/api/status" -TimeoutSec 2 } catch { continue }
    if ($status.success -and $status.data.setup -and !$session.HasExited) {
      Write-Output "New API console: $url/console/channel"
      Write-Output "Close this tunnel with Stop-Process -Id $($session.Id)"
      return
    }
  }
  throw 'New API did not respond. Check the deployment and setup.'
} catch {
  if (!$session.HasExited) { $session.Kill() }
  throw
}
