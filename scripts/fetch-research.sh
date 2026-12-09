#!/usr/bin/env bash
# 复现 Phase 0 调研：浅克隆全部参考仓库到 research/vendor/
# 用法: bash scripts/fetch-research.sh
# 说明: 只读克隆，不安装依赖、不执行任何上游脚本。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR="$ROOT/research/vendor"
mkdir -p "$VENDOR"

# repo|目录名|备注
REPOS=(
  "aureth-labs/dsh-aurabot-qq|dsh-aurabot-qq|MIT，Aurabot 主实现"
  "WangJiu-czy/dsh-bot-v2|dsh-bot-v2|无 License，仅作行为规格"
  "muxicangxin/dsh-douyin|dsh-douyin|无 LICENSE 文件，仅作行为规格"
  "LockyBee/dsh-douyin-agent|dsh-douyin-agent|MIT，抽帧/分镜/ASR 可复用"
  "SenuMirai/dsh-whale-douyin|dsh-whale-douyin|MIT，LockyBee 派生"
  "Kanzhenijuede/dsh-aurabot-douyin|dsh-aurabot-douyin|MIT，最小原型"
  "Kanzhenijuede/aurabot-mod-douyin-chat|aurabot-mod-douyin-chat|MIT，模块形态原型"
  "pcmxiao/dsh-douyin-bridge|dsh-douyin-bridge|MIT"
  "Au-Cu/douyin-agent-bridge|douyin-agent-bridge|MIT"
  "CipherNoct/douyin-cli|douyin-cli|MIT，评论能力最全（外部 Bridge）"
  "Mengtiansoul/dsh-douyin-on-base|dsh-douyin-on-base|MIT，协议侧"
)

for entry in "${REPOS[@]}"; do
  IFS='|' read -r repo dir note <<< "$entry"
  if [ -d "$VENDOR/$dir/.git" ]; then
    echo "skip  $dir ($note)"
    continue
  fi
  echo "clone $repo -> $dir ($note)"
  git clone -q --depth 1 "https://github.com/$repo.git" "$VENDOR/$dir"
done

# deepseek-harness 体积大，只取文档与关键包
DSH="$VENDOR/dsh"
if [ ! -d "$DSH/.git" ]; then
  echo "clone deepseek-ai/deepseek-harness -> dsh (稀疏)"
  git clone -q --depth 1 --filter=blob:none --no-checkout https://github.com/deepseek-ai/deepseek-harness.git "$DSH"
  cd "$DSH"
  git sparse-checkout init --cone
  git sparse-checkout set docs packages/core packages/session packages/preset packages/extensions \
    packages/bundle packages/todo packages/experimental/im packages/experimental/im-connector
  git checkout HEAD >/dev/null 2>&1
  cd - >/dev/null
else
  echo "skip  dsh (已存在)"
fi

echo
echo "各仓库快照："
cd "$VENDOR"
for d in */; do
  d="${d%/}"
  printf '  %-26s %s  %s\n' "$d" "$(git -C "$d" rev-parse --short HEAD)" "$(git -C "$d" log -1 --format=%cs)"
done
