#!/usr/bin/env pwsh
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$KittoEntry = Join-Path (Join-Path $ScriptDir 'bin') 'kitto.mjs'

if (Test-Path (Join-Path (Join-Path $ScriptDir 'bin') 'kitto.ts')) {
  $VitePlusDir = Join-Path (Join-Path $ScriptDir 'node_modules') 'vite-plus'
  if (-not (Test-Path $VitePlusDir)) {
    npm ci --prefix $ScriptDir --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
  $Built = Join-Path (Join-Path (Join-Path $ScriptDir 'dist') 'bin') 'kitto.mjs'
  $NeedsBuild = -not (Test-Path $Built)
  if (-not $NeedsBuild) {
    $BuiltTime = (Get-Item $Built).LastWriteTimeUtc
    $Sources = @('bin', 'lib', 'integration', 'package.json') | ForEach-Object {
      $p = Join-Path $ScriptDir $_
      if (Test-Path $p -PathType Container) { Get-ChildItem -Path $p -Recurse -File }
      elseif (Test-Path $p -PathType Leaf) { Get-Item $p }
    }
    if ($Sources | Where-Object { $_.LastWriteTimeUtc -gt $BuiltTime } | Select-Object -First 1) {
      $NeedsBuild = $true
    }
  }
  if ($NeedsBuild) {
    npm run --prefix $ScriptDir build --silent
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
  $KittoEntry = $Built
}

& node $KittoEntry setup @args
exit $LASTEXITCODE
