$ErrorActionPreference = "Stop"

Write-Host "Rebuilding Wickline container with latest upstream commits..." -ForegroundColor Cyan
docker compose build --no-cache
docker compose up -d

Write-Host "Wickline updated and restarted." -ForegroundColor Green
Write-Host "View logs with: docker compose logs -f" -ForegroundColor Gray
