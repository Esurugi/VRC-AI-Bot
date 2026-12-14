# VRC-AI-Bot v2 - Node 24 + pnpm lightweight container
# OCI Always Free compatible (ARM64/AMD64)

FROM node:24-bookworm-slim

ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# Install runtime dependencies only
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep util-linux sqlite3 \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@10.6.5 --activate

# Create workspace and cache directories
RUN mkdir -p /workspace /pnpm/store \
  && chown -R node:node /workspace /pnpm

WORKDIR /workspace

# Copy package files first for layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Install production dependencies
RUN pnpm install --frozen-lockfile --prod

# Copy source and build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY migrations ./migrations

RUN pnpm build \
  && pnpm prune --prod

# Runtime user
USER node

# Entry point
CMD ["node", "--enable-source-maps", "dist/main.js"]
