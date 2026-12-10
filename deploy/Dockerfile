# NAS Main Coordinator & Versioned Agent Studio Container
# Runs on Synology Container Manager / QNAP Container Station / Linux Docker
FROM node:24-bookworm-slim

ARG JJ_VER=0.48.0
ARG DOLT_VER=2.8.0
ARG GH_VER=2.69.0

RUN apt-get update && apt-get install -y --no-install-recommends \
    git openssh-client ca-certificates curl tar gzip python3 sqlite3 \
  && rm -rf /var/lib/apt/lists/*

# Install native Jujutsu (jj), Dolt, and GitHub CLI (gh) for Linux (amd64 or arm64)
RUN ARCH=$(dpkg --print-architecture) && \
    if [ "$ARCH" = "amd64" ]; then JJ_ARCH="x86_64"; DOLT_ARCH="amd64"; GH_ARCH="amd64"; \
    elif [ "$ARCH" = "arm64" ]; then JJ_ARCH="aarch64"; DOLT_ARCH="arm64"; GH_ARCH="arm64"; \
    else echo "Unsupported arch: $ARCH" && exit 1; fi && \
    curl -fsSL "https://github.com/jj-vcs/jj/releases/download/v${JJ_VER}/jj-v${JJ_VER}-${JJ_ARCH}-unknown-linux-musl.tar.gz" \
      | tar -xz -C /usr/local/bin ./jj && \
    curl -fsSL "https://github.com/dolthub/dolt/releases/download/v${DOLT_VER}/dolt-linux-${DOLT_ARCH}.tar.gz" \
      | tar -xz -C /tmp && mv /tmp/dolt-linux-${DOLT_ARCH}/bin/dolt /usr/local/bin/dolt && rm -rf /tmp/dolt-linux-* && \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VER}/gh_${GH_VER}_linux_${GH_ARCH}.tar.gz" \
      | tar -xz -C /tmp && mv /tmp/gh_${GH_VER}_linux_${GH_ARCH}/bin/gh /usr/local/bin/gh && rm -rf /tmp/gh_*

WORKDIR /app
COPY package*.json ./
# --ignore-scripts: jj and Dolt are installed above, and only package.json is here yet (the postinstall would run scripts/install-tools.js)
RUN npm ci --omit=dev --ignore-scripts || npm install --omit=dev --ignore-scripts
COPY . .

ENV TZ=Asia/Seoul \
    PORT=47862 \
    LIVE_VIEW_HOST=0.0.0.0 \
    CLUSTER_ROLE=nas-coordinator \
    NAS_DATA_DIR=/data \
    AGENTCHAT_MASTER_KEY_FILE=/run/secrets/agentchat/master.key

VOLUME ["/data", "/backups"]
EXPOSE 47862

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:47862/api/work-versions/capabilities >/dev/null || exit 1

CMD ["node", "deploy/start-nas.js"]
