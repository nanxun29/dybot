# 正式应用镜像：DSH 宿主 + dybot 插件
# 构建参数 DSH_PACKAGE 必须显式给出（不同发行方式包名不同，不猜）：
#   docker build -f deploy/Dockerfile.app --build-arg DSH_PACKAGE=@deepseek-ai/dsh@0.2.3-alpha.4 .
FROM registry-1.docker.io/library/node:24-bookworm-slim

ARG DSH_PACKAGE=""
ENV DEBIAN_FRONTEND=noninteractive \
    NODE_OPTIONS=--experimental-strip-types \
    DSH_HOME=/data/dsh \
    DYBO_HOME=/app \
    NPM_CONFIG_PREFIX=/home/dybot/.npm-global \
    PATH=/home/dybot/.npm-global/bin:$PATH

RUN apt-get -o Acquire::Retries=3 -o Acquire::http::Pipeline-Depth=0 update && apt-get -o Acquire::Retries=3 -o Acquire::http::Pipeline-Depth=0 install -y --no-install-recommends \
      ffmpeg ca-certificates curl tini \
    && rm -rf /var/lib/apt/lists/*

# 非 root 运行
RUN useradd -m -u 10001 dybot && mkdir -p /app /data/dsh && chown -R dybot:dybot /app /data

WORKDIR /app
USER dybot

# Install the pinned host before copying application code; source changes do not reinstall DSH.
RUN if [ -z "$DSH_PACKAGE" ]; then \
      echo "ERROR: 必须传 --build-arg DSH_PACKAGE=<dsh 包名@版本>" >&2; exit 1; \
    fi \
    && npm install -g --no-audit --no-fund "$DSH_PACKAGE" \
    && npm cache clean --force \
    && rm -rf /home/dybot/.npm /tmp/npm-* /tmp/v8-compile-cache-* \
    && find /home/dybot/.npm-global -type f -name '*.map' -delete \
    && rm -rf /home/dybot/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/node-pty/prebuilds/win32-* \
              /home/dybot/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/node-pty/prebuilds/darwin-*

COPY --chown=dybot:dybot package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && rm -rf /home/dybot/.npm /tmp/npm-* \
    && find /app/node_modules -type f -name '*.map' -delete
COPY --chown=dybot:dybot tsconfig.json cordis.patch.yml ./
COPY --chown=dybot:dybot src ./src
COPY --chown=dybot:dybot client ./client
COPY --chown=dybot:dybot vendor ./vendor
COPY --chown=dybot:dybot scripts ./scripts
COPY --chown=dybot:dybot probes ./probes
COPY --chown=dybot:dybot docs ./docs
COPY --chown=dybot:dybot deploy/cordis.app.patch.yml ./cordis.app.patch.yml
RUN node scripts/verify-upstreams.mjs

# 插件以 patch 方式挂载（不复制到 DSH 安装目录，升级宿主不丢）
COPY --chown=dybot:dybot deploy/start-app.sh ./start-app.sh

ENV DSH_PATCH=/app/cordis.app.patch.yml

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD ["sh", "/app/start-app.sh", "--healthcheck"]

EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
# 正式启动：DSH web profile + 我们的 patch；不再跑 env-probe
CMD ["sh", "/app/start-app.sh"]
