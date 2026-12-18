# WARUDO Agent Bridge installer for Windows.
#
# One line (PowerShell):
#   irm https://raw.githubusercontent.com/StudioRaming/warudo-agent-bridge/main/install.ps1 | iex
#
# With options, save the script first and run it:
#   .\install.ps1 -Clients claude-code,codex -Warudo "D:\SteamLibrary\steamapps\common\Warudo"
# or set them as environment variables before the one-liner:
#   $env:WARUDO_AGENT_BRIDGE_CLIENTS = "claude-code,codex"; irm ... | iex
#
# The script only makes sure Node.js 20+ is present, then runs
#   npx --yes @studioraming/warudo-agent-bridge@latest install
# which copies the bridge to %USERPROFILE%\.warudo-agent-bridge, installs the WARUDO runtime and
# registers the MCP server with the AI clients it finds (backups are kept for every file it edits).
# It never calls exit, so the PowerShell window stays open when run with iex.

function Install-WarudoAgentBridge {
  param(
    # string[]: PowerShell parses -Clients claude-code,codex as an array, and [string] would join it with a space.
    [string[]]$Clients = $env:WARUDO_AGENT_BRIDGE_CLIENTS,
    [string]$Warudo = $env:WARUDO_PATH,
    [string]$Source = $env:WARUDO_AGENT_BRIDGE_SOURCE,
    [switch]$SkipRuntime
  )
  if (-not $Source) { $Source = '@studioraming/warudo-agent-bridge@latest' }

  function Get-NodeMajor {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) { return 0 }
    $version = (& $node.Source --version) 2>$null
    if ($version -match '^v(\d+)\.') { return [int]$Matches[1] }
    return 0
  }

  function Update-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ';'
  }

  Write-Host 'WARUDO Agent Bridge installer' -ForegroundColor Cyan

  $major = Get-NodeMajor
  if ($major -lt 20) {
    if ($major -gt 0) { Write-Host "Node.js $major found; version 20 or newer is needed." -ForegroundColor Yellow }
    else { Write-Host 'Node.js was not found; version 20 or newer is needed.' -ForegroundColor Yellow }
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
      Write-Host 'Install Node.js LTS from https://nodejs.org, open a new PowerShell window and run this installer again.' -ForegroundColor Yellow
      return
    }
    $answer = Read-Host 'Install Node.js LTS now with winget? [Y/n]'
    if ($answer -and $answer -notmatch '^(y|yes)$') {
      Write-Host 'Stopped. Install Node.js 20+ and run the installer again.' -ForegroundColor Yellow
      return
    }
    & $winget.Source install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements
    Update-SessionPath
    $major = Get-NodeMajor
    if ($major -lt 20) {
      Write-Host 'Node.js is installed but not visible in this window yet. Open a new PowerShell window and run the installer again.' -ForegroundColor Yellow
      return
    }
  }

  $arguments = @('--yes', $Source, 'install')
  if ($Clients) { $arguments += @('--clients', ($Clients -join ',')) }
  # Trailing \ dropped (a drive root keeps its own): Windows PowerShell 5.1 quotes a value with a space as
  # "D:\Steam Library\Warudo\" and node reads the final \" as a literal quote.
  if ($Warudo) { $arguments += @('--warudo', ($Warudo -replace '(?<=[^\\:])\\+$', '')) }
  if ($SkipRuntime) { $arguments += '--skip-runtime' }

  # Not & npx: PowerShell resolves it to npx.ps1, which the Windows default execution policy (Restricted) refuses
  # to load while irm | iex itself still runs. npx.cmd would pass the arguments through cmd.exe, which cuts a
  # folder name at & or ^ and expands %NAME%, so run npm's npx-cli.js with node the way both of them do.
  # A shim without npm beside it (volta, scoop) is called as it is.
  # -All keeps PATH order, so this is the npx the user would get; the extensionless npx is the sh script.
  $npx = Get-Command npx -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Extension -in '.cmd', '.exe' } | Select-Object -First 1
  if (-not $npx) {
    Write-Host 'npx was not found next to Node.js. Reinstall Node.js LTS from https://nodejs.org, open a new PowerShell window and run this installer again.' -ForegroundColor Red
    return
  }
  $npxDir = Split-Path -Parent $npx.Source
  $npxCli = Join-Path $npxDir 'node_modules\npm\bin\npx-cli.js'
  $nodeExe = Join-Path $npxDir 'node.exe'
  if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = 'node' }

  Write-Host "Running: npx $($arguments -join ' ')" -ForegroundColor DarkGray
  if (Test-Path -LiteralPath $npxCli) { & $nodeExe $npxCli @arguments }
  else { & $npx.Source @arguments }
  if ($LASTEXITCODE -ne 0) {
    Write-Host "The installer stopped with exit code $LASTEXITCODE. Details are above; 'npx.cmd --yes $Source doctor' checks the setup." -ForegroundColor Red
    return
  }
  Write-Host ''
  Write-Host 'Done. Restart your AI client (Claude Code, Codex, Claude Desktop or Cursor) and ask it to call warudo_status.' -ForegroundColor Green
}

Install-WarudoAgentBridge @args
