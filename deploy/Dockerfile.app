# 正式应用镜像：DSH 宿主 + dybot 插件
# 构建参数 DSH_PACKAGE 必须显式给出（不同发行方式包名不同，不猜）：
#   docker build -f deploy/Dockerfile.app --build-arg DSH_PACKAGE=deepseek-harness@0.2.3-alpha.4 .
FROM node:22-bookworm-slim

ARG DSH_PACKAGE=""
ENV DEBIAN_FRONTEND=noninteractive \
    NODE_OPTIONS=--experimental-strip-types \
    DSH_HOME=/data/dsh \
    DYBO_HOME=/app

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates curl tini \
    && rm -rf /var/lib/apt/lists/*

# 非 root 运行
RUN useradd -m -u 10001 dybot && mkdir -p /app /data/dsh && chown -R dybot:dybot /app /data

WORKDIR /app
COPY --chown=dybot:dybot package.json tsconfig.json cordis.patch.yml ./
COPY --chown=dybot:dybot src ./src
COPY --chown=dybot:dybot probes ./probes
COPY --chown=dybot:dybot docs ./docs

USER dybot

# 安装 DSH：包名/版本由构建参数决定，不给默认值避免装错东西
RUN if [ -z "$DSH_PACKAGE" ]; then \
      echo "ERROR: 必须传 --build-arg DSH_PACKAGE=<dsh 包名@版本>；参见 deploy/README.md" >&2; exit 1; \
    fi && npm install -g "$DSH_PACKAGE"

# 插件以 patch 方式挂载（不复制到 DSH 安装目录，升级宿主不丢）
ENV DSH_PATCH=/app/cordis.patch.yml

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${DYBO_PORT:-8080}/api/douyin/capabilities" >/dev/null || exit 1

EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
# 正式启动：DSH web profile + 我们的 patch；不再跑 env-probe
CMD ["sh", "-c", "exec dsh --profile web --patch \"$DSH_PATCH\""]
