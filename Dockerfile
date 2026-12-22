# ---------- Stage 1: build ----------
FROM node:20-alpine AS builder
WORKDIR /app

# Install deps (use lockfile if present)
COPY package*.json ./
RUN npm ci

# Copy source & build
COPY tsconfig.json nest-cli.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---------- Stage 2: runtime ----------
FROM node:20-alpine AS runtime
ENV NODE_ENV=production \
    TZ=UTC

# Non-root user
RUN addgroup -S app && adduser -S app -G app
WORKDIR /app

COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/dist ./dist
COPY --from=builder --chown=app:app /app/package.json ./package.json
RUN mkdir -p /app/data && chown app:app /app/data

USER app

# No HTTP server exposed (bot is outbound-only). Healthcheck via node.
HEALTHCHECK --interval=60s --timeout=10s --start-period=20s --retries=3 \
  CMD node -e "process.exit(0)"

CMD ["node", "dist/main.js"]
