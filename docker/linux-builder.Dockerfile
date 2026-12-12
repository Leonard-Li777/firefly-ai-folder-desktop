# syntax=docker/dockerfile:1.7
# ==============================================================================
# Firefly AI Folder Desktop — Linux (Debian 12 Bookworm) 预构建 CI 镜像
# 严格维持 Linux 双轨隔离不变量：
#   - 基镜像：node:20-bookworm multi-arch manifest list index digest（含 linux/amd64 & linux/arm64）
#   - 宿主 Node 20.18.0 + pnpm 9.15.4（对应 Electron 32.2.0 / ABI 128 + better-sqlite3@11.8.1）
#   - 独立 Node 24.15.0 安装于 /opt/node24（专供 BLA 防逆向加固，严禁污染 Node 20 PATH）
#   - 预装 gh CLI、dpkg/rpm/fakeroot、xvfb/procps/xauth、zstd 等全量打包与双包验活依赖
# ==============================================================================

FROM node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5

ARG TARGETARCH
ARG NODE20_VERSION=20.18.0
ARG NODE24_VERSION=24.15.0
ARG PNPM_VERSION=9.15.4
ARG GH_VERSION=2.67.0

ENV DEBIAN_FRONTEND=noninteractive \
    NPM_CONFIG_UNSAFE_PERM=true \
    PYTHON=python3 \
    FF_BLA_NODE_BIN=/opt/node24/bin/node

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# 1. 安装全量 Linux 构建、打包（deb/rpm）与双包 Xvfb 烟雾验活系统依赖
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential \
      make \
      g++ \
      python3 \
      fakeroot \
      dpkg \
      rpm \
      libnss3 \
      libnspr4 \
      libatk1.0-0 \
      libatk-bridge2.0-0 \
      libcups2 \
      libdrm2 \
      libgtk-3-0 \
      libgbm1 \
      libasound2 \
      libxshmfence1 \
      libx11-xcb1 \
      p7zip-full \
      curl \
      tar \
      xz-utils \
      ca-certificates \
      git \
      xvfb \
      procps \
      xauth \
      zstd \
    && rm -rf /var/lib/apt/lists/*

# 2. 精确锁定宿主 Node 20.18.0 与 pnpm 9.15.4（与 Electron 32.2.0 / Node 20 ABI 严格对齐）
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) NODE_ARCH="x64" ;; \
      arm64) NODE_ARCH="arm64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    TARBALL="node-v${NODE20_VERSION}-linux-${NODE_ARCH}.tar.xz"; \
    cd /tmp; \
    curl -fsSL "https://nodejs.org/dist/v${NODE20_VERSION}/${TARBALL}" -o "${TARBALL}"; \
    curl -fsSL "https://nodejs.org/dist/v${NODE20_VERSION}/SHASUMS256.txt" -o SHASUMS256.txt; \
    grep " ${TARBALL}$" SHASUMS256.txt | sha256sum -c -; \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack; \
    tar -xJf "${TARBALL}" -C /usr/local --strip-components=1; \
    rm -f "${TARBALL}" SHASUMS256.txt /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md; \
    npm install -g "pnpm@${PNPM_VERSION}"; \
    npm cache clean --force

# 3. 预装独立 Node 24.15.0 至 /opt/node24（专供 BLA 分层加固，不加入全局 PATH）
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) NODE_ARCH="x64" ;; \
      arm64) NODE_ARCH="arm64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    TARBALL="node-v${NODE24_VERSION}-linux-${NODE_ARCH}.tar.xz"; \
    mkdir -p /opt/node24; \
    cd /tmp; \
    curl -fsSL "https://nodejs.org/dist/v${NODE24_VERSION}/${TARBALL}" -o "${TARBALL}"; \
    curl -fsSL "https://nodejs.org/dist/v${NODE24_VERSION}/SHASUMS256.txt" -o SHASUMS256.txt; \
    grep " ${TARBALL}$" SHASUMS256.txt | sha256sum -c -; \
    tar -xJf "${TARBALL}" -C /opt/node24 --strip-components=1; \
    rm -f "${TARBALL}" SHASUMS256.txt

# 4. 安装静态 gh CLI 至 /usr/local/bin/gh
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) GH_ARCH="amd64" ;; \
      arm64) GH_ARCH="arm64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    TARBALL="gh_${GH_VERSION}_linux_${GH_ARCH}.tar.gz"; \
    CHECKSUMS="gh_${GH_VERSION}_checksums.txt"; \
    mkdir -p /tmp/gh-setup; \
    cd /tmp/gh-setup; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${TARBALL}" -o "${TARBALL}"; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${CHECKSUMS}" -o "${CHECKSUMS}"; \
    grep " ${TARBALL}$" "${CHECKSUMS}" | sha256sum -c -; \
    tar -xzf "${TARBALL}" -C /tmp/gh-setup; \
    install -m 0755 "/tmp/gh-setup/gh_${GH_VERSION}_linux_${GH_ARCH}/bin/gh" /usr/local/bin/gh; \
    rm -rf /tmp/gh-setup

# 5. 构建期多架构全工具链自检（任意检查非 0 即中止构建，阻断坏镜像推送至 GHCR）
RUN set -euo pipefail; \
    echo "=== Firefly Linux Builder 全工具链自检 (${TARGETARCH}) ==="; \
    test "$(node -v)" = "v${NODE20_VERSION}"; \
    test "$(pnpm -v)" = "${PNPM_VERSION}"; \
    test "$(/opt/node24/bin/node -v)" = "v${NODE24_VERSION}"; \
    test "${FF_BLA_NODE_BIN:-}" = "/opt/node24/bin/node"; \
    gh --version; \
    dpkg --version >/dev/null; \
    rpm --version; \
    fakeroot --version; \
    command -v xvfb-run; \
    xvfb-run --help >/dev/null; \
    ps --version; \
    command -v xauth; \
    zstd --version; \
    python3 --version; \
    7z --help >/dev/null; \
    echo "✅ 全工具链自检通过 (${TARGETARCH})"
