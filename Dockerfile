# VRC-AI-Bot v2 - Node 24 + pnpm lightweight container
# OCI Always Free compatible (ARM64/AMD64)

FROM node:24-bookworm-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@10.6.5 --activate

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY migrations ./migrations
COPY config ./config

RUN pnpm build \
  && pnpm prune --prod

FROM node:24-bookworm-slim AS runtime

ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# Install runtime dependencies only
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates util-linux sqlite3 \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@10.6.5 --activate

# Create workspace and cache directories
RUN mkdir -p /workspace /pnpm/store \
  && chown -R node:node /workspace /pnpm

WORKDIR /workspace

COPY --from=builder --chown=node:node /workspace/package.json /workspace/pnpm-lock.yaml /workspace/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /workspace/node_modules ./node_modules
COPY --from=builder --chown=node:node /workspace/dist ./dist
COPY --from=builder --chown=node:node /workspace/migrations ./migrations
COPY --from=builder --chown=node:node /workspace/config ./config
COPY --chown=node:node scripts ./scripts

# Runtime user
USER node

# Entry point
CMD ["node", "--enable-source-maps", "dist/main.js"]
