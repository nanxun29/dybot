#!/bin/sh
# 单账号 Chromium 启动脚本。
# 三条硬约束：
#   1) CDP 只绑回环（9223），对外由 socat 转发到容器网络的 9222；
#   2) Profile 目录必须持久化，否则重启就掉登录；
#   3) 不做任何指纹伪造/风控绕过，只用常规参数。
set -eu

PROFILE_DIR="${PROFILE_DIR:-/profile}"
START_URL="${START_URL:-https://www.douyin.com/user/self}"
CHROME_BIN="$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v chrome)"

if [ -z "${CHROME_BIN:-}" ]; then
  echo "[start-chrome] 找不到 Chromium" >&2
  exit 1
fi

# 等 Xvfb 就绪（最多 30s）
i=0
while [ ! -S /tmp/.X11-unix/X99 ] && [ "$i" -lt 60 ]; do
  i=$((i + 1))
  sleep 0.5
done

mkdir -p "$PROFILE_DIR" "/var/log/browser"

# 清理残留的同一 profile 进程，避免 "profile in use"
if command -v pkill >/dev/null 2>&1; then
  pkill -f "user-data-dir=$PROFILE_DIR" 2>/dev/null || true
fi

# Dedicated non-root Docker process; isolation is provided by the container.
exec "$CHROME_BIN" \
  --user-data-dir="$PROFILE_DIR" \
  --no-sandbox \
  --remote-debugging-port=9223 \
  --remote-debugging-address=127.0.0.1 \
  --no-first-run \
  --no-default-browser-check \
  --disable-dev-shm-usage \
  --disable-gpu \
  --disable-features=Translate,MediaRouter \
  --window-size=1440,900 \
  --start-maximized \
  "$START_URL"
