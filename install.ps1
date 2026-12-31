#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$PluginsRoot
)

$ErrorActionPreference = "Stop"

$source = $PSScriptRoot
if (-not (Test-Path (Join-Path $source "init.js"))) {
    $bundled = Join-Path $PSScriptRoot "free-messages"
    if (Test-Path (Join-Path $bundled "init.js")) {
        $source = $bundled
    } else {
        throw "init.js not found next to this script or in .\free-messages\."
    }
}

if (-not $PluginsRoot) {
    if ($env:OPENCODE_CONFIG_DIR) {
        $PluginsRoot = Join-Path $env:OPENCODE_CONFIG_DIR "plugins"
    } else {
        $PluginsRoot = Join-Path $HOME ".config\opencode\plugins"
    }
}

$target = Join-Path $PluginsRoot "free-messages"
New-Item -ItemType Directory -Path $target -Force | Out-Null

Copy-Item (Join-Path $source "init.js") (Join-Path $target "init.js") -Force
Copy-Item (Join-Path $source "plugin.toml") (Join-Path $target "plugin.toml") -Force

Write-Host "Installed Free quota gauge (free-messages) to:"
Write-Host "  $target"
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Restart OpenCode Desktop (or reload the plugin under Settings -> Extensions -> Plugins)."
Write-Host "  2. Enable/approve 'Free quota gauge' if OpenCode asks."
Write-Host "  3. Open a session: the ring and counter appear in the composer toolbar."
