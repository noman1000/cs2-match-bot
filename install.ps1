# Sets up the CS2 match bot on Windows: checks Docker, writes .env, logs the bot account in,
# adds your player, and starts the bot. Safe to run again: it keeps what is already set up.
#
#   powershell -ExecutionPolicy Bypass -File install.ps1

# Not 'Stop': Windows PowerShell 5.1 turns anything docker prints to stderr (including normal
# progress output) into an error. Failures are caught through $LASTEXITCODE and `throw` instead.
$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

function Ask([string]$question, [string]$default = '') {
    $suffix = ''
    if ($default) { $suffix = " [$default]" }
    $answer = Read-Host "$question$suffix"
    if ([string]::IsNullOrWhiteSpace($answer)) { return $default }
    return $answer.Trim()
}

function Compose {
    & docker compose @args
    if ($LASTEXITCODE -ne 0) { throw "docker compose $($args -join ' ') failed." }
}

Write-Host "`n== CS2 match bot setup ==`n"
Write-Host 'The match bot runs in Docker, so Docker Desktop must be installed and running whenever you'
Write-Host 'want new matches downloaded. This script checks for it and can install it.'
Write-Host ''

# 1. Docker
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Write-Host 'Docker is not installed. The bot runs in Docker Desktop.'
    $yes = Ask 'Install Docker Desktop now with winget? (y/n)' 'y'
    if ($yes -match '^[yY]') {
        winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
        Write-Host "`nDocker Desktop is installed. Start it (it may ask you to restart Windows first), then run this script again."
    } else {
        Write-Host 'Get Docker Desktop from https://www.docker.com/products/docker-desktop/ and run this script again.'
    }
    exit 1
}
docker info 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Host 'Docker is installed but not running. Start Docker Desktop from the Start menu, wait until it says'
    Write-Host '"Engine running" (the first start can take a few minutes), then run this script again.'
    exit 1
}

# 2. Settings
if (Test-Path .env) {
    Write-Host 'Keeping the existing settings in .env (delete it to start over).'
} else {
    Write-Host 'The bot needs a Steam Web API key: https://steamcommunity.com/dev/apikey'
    Write-Host '(The account needs at least $5 spent on Steam and the Steam Guard Mobile Authenticator on; your main account is fine.)'
    $key = Ask 'Steam Web API key'
    if ($key -notmatch '^[0-9A-Fa-f]{32}$') { throw 'That does not look like a Steam Web API key (32 hex characters).' }
    $defaultFolder = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'CS2 Match Demos'
    $folder = Ask 'Folder to save demos in' $defaultFolder
    $minutes = Ask 'Check for new matches every how many minutes' '10'
    @(
        "STEAM_API_KEY=$key",
        "DEMOS_FOLDER=$folder",
        "POLL_MINUTES=$minutes",
        'STATUS_PORT=8730'
    ) | Set-Content -Encoding ascii .env
    Write-Host 'Saved settings to .env.'
}
# The app connects to the bot with this token. Older setups have none yet: add one.
if (-not (Select-String -Path .env -Pattern '^BOT_TOKEN=.+' -Quiet)) {
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    $lines = @(Get-Content .env | Where-Object { $_ -notmatch '^BOT_TOKEN=' }) + "BOT_TOKEN=$token"
    $lines | Set-Content -Encoding ascii .env
    Write-Host 'Made a bot token for Postplant.'
}
$demosFolder = ((Get-Content .env | Where-Object { $_ -like 'DEMOS_FOLDER=*' }) -replace '^DEMOS_FOLDER=', '').Trim()
if (-not $demosFolder) { $demosFolder = '.\demos' }
New-Item -ItemType Directory -Force -Path data, $demosFolder | Out-Null

# 3. Build
Write-Host "`nBuilding the bot (the first time takes a minute)..."
Compose build

# 4. Log the bot account in once
if (Test-Path data\refresh-token) {
    Write-Host 'The bot account is already logged in.'
} else {
    Write-Host "`nNow log in with the account the bot should use. An alt is best; your main works too"
    Write-Host '(see README: the bot steps aside while you play, but its saved login token is a full login).'
    Compose run --rm match-bot login
}

# 5. Players
do {
    $add = Ask "`nAdd a player to follow? (y/n)" 'y'
    if ($add -match '^[yY]') { Compose run --rm match-bot add-player }
} while ($add -match '^[yY]')

# 6. Start
Compose up -d
$resolved = (Resolve-Path -LiteralPath $demosFolder).Path
$envValue = { param($name) ((Get-Content .env | Where-Object { $_ -like "$name=*" }) -replace "^$name=", '').Trim() }
$port = & $envValue 'STATUS_PORT'
if (-not $port) { $port = '8730' }
Write-Host "`nThe bot is running, and starts again whenever Docker Desktop starts."
Write-Host "New demos are saved to: $resolved"
Write-Host "`nTo connect Postplant, open Settings -> Match bot -> Connect to a bot and enter:"
Write-Host "  Address: http://127.0.0.1:$port"
Write-Host "  Token:   $(& $envValue 'BOT_TOKEN')"
Write-Host "`nLog: docker compose logs -f    Stop: docker compose down"
