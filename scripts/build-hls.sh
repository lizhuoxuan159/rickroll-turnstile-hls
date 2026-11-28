#!/usr/bin/env bash
#
# 把原始 mp4 无损转封装成 HLS 分片流。
#
# 用 -c copy 只重排容器，不重新编码，所以画质零损失、速度极快（几分钟的视频几秒跑完）。
# 体积会比原文件略大（本例 24.35 MB → 25.6 MB，+5.2%），代价是每个分片多一层
# MPEG-TS 包头，换来的是可以按片发放、按需加载。
#
# 用法：
#   ./scripts/build-hls.sh               # 默认读 assets/rickroll.mp4，输出到 public/media
#   ./scripts/build-hls.sh 源.mp4 输出目录

set -euo pipefail

SRC="${1:-assets/rickroll.mp4}"
OUT="${2:-public/media}"
SEG_SECONDS="${SEG_SECONDS:-5}"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "缺少 ffmpeg，先装：brew install ffmpeg  /  apt install ffmpeg" >&2
  exit 1
fi

if [ ! -f "$SRC" ]; then
  echo "找不到源文件：$SRC" >&2
  echo "把要整蛊的视频放成 assets/rickroll.mp4，或把路径作为第一个参数传进来。" >&2
  exit 1
fi

mkdir -p "$OUT"
rm -f "$OUT"/*.ts "$OUT"/index.m3u8

echo "转封装：$SRC → $OUT（每段 ${SEG_SECONDS}s）"

ffmpeg -hide_banner -loglevel warning -y \
  -i "$SRC" \
  -c copy \
  -f hls \
  -hls_time "$SEG_SECONDS" \
  -hls_playlist_type vod \
  -hls_segment_filename "$OUT/seg%03d.ts" \
  "$OUT/index.m3u8"

COUNT=$(find "$OUT" -name 'seg*.ts' | wc -l | tr -d ' ')
SIZE=$(du -sh "$OUT" | cut -f1)
echo "完成：${COUNT} 个分片，共 ${SIZE}"
echo
echo "提醒：public/media/ 已在 .gitignore 里，分片不会进版本库。"
echo "部署时先跑本脚本，再 npx wrangler pages deploy public。"
