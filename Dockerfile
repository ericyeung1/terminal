# Dockerfile for patched Wickline Terminal
# Builds directly from this local folder (does NOT clone upstream GitHub) and runs as non-root `node`.

FROM node:24-slim

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=5173
ENV WICKLINE_DATA_DIR=/data

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .
RUN mkdir -p /data && chown -R node:node /app /data

USER node

VOLUME ["/data"]
EXPOSE 5173

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5173) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
