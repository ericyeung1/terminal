Set-Location "G:\My Drive\project\terminal"
Copy-Item "backups\pre-moomoo-ws-20261203-220252\*" . -Recurse -Force
node --check server.mjs
node --check public\js\chart-view.js
node --check public\js\datafeed.js
docker compose up -d --build
