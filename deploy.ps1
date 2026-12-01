<#
.SYNOPSIS
    Copies Wanderdrop to the lab server, then rebuilds and restarts its container.
.DESCRIPTION
    Packs the site files, replaces ~/apps/wanderdrop/src on the server with them, and runs docker compose there.
    -DryRun builds the package and shows the server-side script without connecting.
.EXAMPLE
    powershell -File deploy.ps1
#>
param(
    [string]$Server = 'gemify@192.168.0.51',
    [string]$Key = (Join-Path $env:USERPROFILE '.ssh\gemify_staging'),
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$name = 'wanderdrop'
$files = @('Dockerfile', '.dockerignore', 'compose.yml', 'Caddyfile', 'index.html', 'config.js', 'css', 'js', 'data')

$remote = @'
set -e
d=~/apps/__NAME__
mkdir -p $d
docker network inspect apps >/dev/null 2>&1 || docker network create apps
rm -rf $d/src.new
mkdir $d/src.new
tar -xzf /tmp/__NAME__-release.tgz -C $d/src.new
rm -f /tmp/__NAME__-release.tgz /tmp/__NAME__-deploy.sh
rm -rf $d/src
mv $d/src.new $d/src
cd $d/src
docker compose up -d --build
docker compose ps
'@
$remote = ($remote -replace '__NAME__', $name) -replace "`r", ''

$tgz = Join-Path $env:TEMP "$name-release.tgz"
$sh = Join-Path $env:TEMP "$name-deploy.sh"
& "$env:SystemRoot\System32\tar.exe" -czf $tgz -C $PSScriptRoot @files
if ($LASTEXITCODE -ne 0) { throw "tar failed ($LASTEXITCODE)" }
[IO.File]::WriteAllText($sh, $remote, (New-Object Text.UTF8Encoding $false))   # no BOM, LF only

if ($DryRun) {
    Write-Host "Package: $tgz ($([math]::Round((Get-Item $tgz).Length / 1KB)) KB)"
    & "$env:SystemRoot\System32\tar.exe" -tzf $tgz
    Write-Host "`nWould run on ${Server}:`n$remote"
    return
}

$opts = @('-i', $Key, '-o', 'BatchMode=yes')
& scp.exe @opts $tgz $sh "${Server}:/tmp/"
if ($LASTEXITCODE -ne 0) { throw "scp failed ($LASTEXITCODE)" }
Remove-Item $tgz, $sh
& ssh.exe @opts $Server "bash /tmp/$name-deploy.sh"
if ($LASTEXITCODE -ne 0) { throw "The deploy failed on the server ($LASTEXITCODE)." }
Write-Host "Deployed. Open https://$name.gemify.me"
