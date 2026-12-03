$ErrorActionPreference = "Stop"

Write-Host "Checking Docker..." -ForegroundColor Cyan
docker info *> $null
if ($LASTEXITCODE -ne 0) {
    Write-Error "Docker Desktop does not appear to be running. Please start Docker Desktop and try again."
    exit 1
}

if (-not (Test-Path ".env") -and (Test-Path ".env.example")) {
    Copy-Item ".env.example" ".env"
    Write-Host "Created .env from .env.example" -ForegroundColor Yellow
}

Write-Host "Building and starting Wickline (Multi-Chart Replay Edition)..." -ForegroundColor Cyan
docker compose up -d --build

$port = "5173"
if (Test-Path ".env") {
    $line = Get-Content ".env" | Where-Object { $_ -match "^WICKLINE_PORT=" } | Select-Object -First 1
    if ($line) {
        $port = ($line -split "=", 2)[1].Trim()
    }
}

Write-Host ""
Write-Host "Wickline is starting up!" -ForegroundColor Green
Write-Host "Open in your browser: http://localhost:$port" -ForegroundColor Green
Write-Host "View logs anytime with: docker compose logs -f" -ForegroundColor Gray
