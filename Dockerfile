# =============================================================================
# 944 Trafik — production Docker image
# =============================================================================

# ---- Stage 1: install dependencies ----
FROM node:20-bookworm-slim AS deps
WORKDIR /app

# prisma/schema.prisma is required by the postinstall "prisma generate" step
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

# ---- Stage 2: build (next build) ----
FROM node:20-bookworm-slim AS builder
WORKDIR /app

# Build tools for native modules (sharp, prisma engines)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# NEXT_PUBLIC_* are inlined into the client bundle at build time.
# These are public values (exposed to the browser anyway), so build args are safe.
ARG NEXT_PUBLIC_BASE_URL=https://944taxi.com
ARG NEXT_PUBLIC_SOCKET_URL=https://944taxi.com
ARG NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=
ARG NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=
ARG NEXT_PUBLIC_WHATSAPP_NUMBER=+4526444944
ENV NEXT_PUBLIC_BASE_URL=$NEXT_PUBLIC_BASE_URL \
    NEXT_PUBLIC_SOCKET_URL=$NEXT_PUBLIC_SOCKET_URL \
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=$NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY \
    NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=$NEXT_PUBLIC_GOOGLE_MAPS_API_KEY \
    NEXT_PUBLIC_WHATSAPP_NUMBER=$NEXT_PUBLIC_WHATSAPP_NUMBER

RUN npm run build

# ---- Stage 3: runtime ----
FROM node:20-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV TZ=Europe/Copenhagen

# Chromium system libraries for puppeteer (invoice PDF) + openssl for prisma engines + tzdata for Europe/Copenhagen timezone
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl ca-certificates fonts-liberation tzdata \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdbus-1-3 libdrm2 \
    libgbm1 libgtk-3-0 libnspr4 libnss3 libx11-xcb1 libxcomposite1 libxdamage1 \
    libxfixes3 libxkbcommon0 libxrandr2 xdg-utils \
    && rm -rf /var/lib/apt/lists/*

# Copy installed deps (includes dev deps such as tsx, needed at runtime)
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY . .

# Remove env files baked into the image — secrets are injected at runtime via env_file
RUN rm -f .env.production .env .env.local .env.development .env.test

EXPOSE 3000

CMD ["npx", "tsx", "server.js"]
