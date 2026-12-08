FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.358
ARG CODEX_VERSION=0.177.4
ARG BUN_VERSION=1.3.13
# CLIs a cloud session's agent can use with a Workspace Cloud Environment's variables. Supabase matches the version the
# repository's own tooling uses.
ARG SUPABASE_CLI_VERSION=2.111.0
ARG VERCEL_CLI_VERSION=68.9.0
# SHA-256 of bun-linux-x64.zip, from the release's SHASUMS256.txt.
ARG BUN_SHA256=79c0771fa8b92c33aae41e15a0e0d307ea99d0e2f00317c71c6c53237a78e25a

# Use a runtime supported by the pinned Claude Code release. The image uses
# Debian packages available to Fly's remote builder and does not rely on a
# local architecture-specific build cache.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    gosu \
    iptables \
    postgresql-client \
    python3 \
    ripgrep \
    tini \
    tmux \
    unzip \
  && rm -rf /var/lib/apt/lists/* \
  && GH_VERSION=2.67.0 \
  && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" -o /tmp/gh.tar.gz \
  && mkdir -p /usr/local/lib/gh \
  && tar -xzf /tmp/gh.tar.gz --strip-components=2 -C /usr/local/lib/gh "gh_${GH_VERSION}_linux_amd64/bin/gh" \
  && rm /tmp/gh.tar.gz \
  && curl -fsSL "https://github.com/supabase/cli/releases/download/v${SUPABASE_CLI_VERSION}/supabase_linux_amd64.tar.gz" -o /tmp/supabase.tar.gz \
  && tar -xzf /tmp/supabase.tar.gz -C /usr/local/bin supabase \
  && rm /tmp/supabase.tar.gz \
  && test "$(/usr/local/bin/supabase --version)" = "${SUPABASE_CLI_VERSION}" \
  && npm install --global "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "vercel@${VERCEL_CLI_VERSION}" \
  && npm cache clean --force \
  && useradd --create-home --shell /bin/bash agent

# Bun runs the cloud-session host. The zip is checked against BUN_SHA256 before it is unpacked.
RUN curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o /tmp/bun.zip \
  && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
  && unzip -j /tmp/bun.zip 'bun-linux-x64/bun' -d /usr/local/bin \
  && rm /tmp/bun.zip \
  && chmod 0755 /usr/local/bin/bun \
  && test "$(/usr/local/bin/bun --version)" = "${BUN_VERSION}"

# Renders shorts: Remotion, Chrome Headless Shell with its libraries, and the bundled template. The build downloads
# Chrome and bundles the template once, so a run only renders. Build-only packages are removed afterwards.
RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-inter \
    fonts-noto-color-emoji \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libgbm1 \
    libnss3 \
    libpango-1.0-0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
  && rm -rf /var/lib/apt/lists/*
COPY short-template /opt/draft/short
RUN cd /opt/draft/short \
  && npm ci --no-audit --no-fund \
  && node build.mjs \
  && npm prune --omit=dev --no-audit --no-fund \
  && npm cache clean --force \
  && chmod -R a+rX /opt/draft/short \
  && printf '#!/bin/sh\nexec node /opt/draft/short/render-short.mjs "$@"\n' > /usr/local/bin/render-short \
  && chmod 0755 /usr/local/bin/render-short

# runner.mjs, host.mjs and computer.mjs are not in git. `bun run build:runner`, `bun run build:host` and `bun run build:computer` (from backend) write them into this folder.
COPY runner.mjs /opt/draft/runner.mjs
COPY host.mjs /opt/draft/host.mjs
COPY computer.mjs /opt/draft/computer.mjs
COPY configure-egress.sh /usr/local/sbin/configure-egress.sh
COPY configure-open-egress.sh /usr/local/sbin/configure-open-egress.sh
COPY entrypoint.sh /usr/local/bin/draft-entrypoint
COPY draft-github-token /usr/local/bin/draft-github-token
COPY git-credential-draft /usr/local/bin/git-credential-draft
COPY gh /usr/local/bin/gh
RUN chmod 0755 \
    /opt/draft/runner.mjs \
    /opt/draft/host.mjs \
    /opt/draft/computer.mjs \
    /usr/local/bin/draft-entrypoint \
    /usr/local/sbin/configure-egress.sh \
    /usr/local/sbin/configure-open-egress.sh \
    /usr/local/bin/draft-github-token \
    /usr/local/bin/git-credential-draft \
    /usr/local/bin/gh \
  && git config --system credential.https://github.com.helper draft

WORKDIR /run
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/draft-entrypoint"]
