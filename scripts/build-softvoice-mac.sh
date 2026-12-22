#!/usr/bin/env bash
# 在 Apple Silicon Mac 上从源码构建 SoftVoice（轻核语音）macOS 运行时目录：
# qwentts.cpp 原生 Metal 构建产出 libqwen.dylib（ABI 5），加上 Q8 GGUF 模型与 Python venv
# （numpy、soundfile）。插件本身不提供 macOS 托管下载，用本脚本生成的目录填进面板即可。
#
# 用法：
#   bash scripts/build-softvoice-mac.sh [--out <目录>] [--models <已有模型目录>]
#
# 默认输出目录：$HOME/CoopanionVoice/softvoice-mac（必须是不含中文的纯英文/ASCII 路径）
# 依赖：Xcode 命令行工具（clang/cmake 需可用）、git、python3（3.9+）、curl、shasum
#
# 说明：qwentts.cpp 的 Metal 构建配方来自上游 PR #39（buildmetal.sh）；脚本拉取该 PR 分支，
# 并优先检出已记录的提交 e3ac783（PR 更新时仍退回 PR 分支头）。首次构建需下载 ggml 等
# 子模块并编译，耗时取决于机器。
set -euo pipefail

QWEN_REPO="https://github.com/ServeurpersoCom/qwentts.cpp.git"
QWEN_PR_REF="pull/39/head"
QWEN_PINNED_COMMIT="e3ac783ef703935b584c89fe6476004cfe9f0ab8"
MODEL_REV="b7ee2e8c7459c3bea99da23e3d178125a7d1713c"
TALKER="qwen-talker-0.6b-base-Q8_0.gguf"
TOKENIZER="qwen-tokenizer-12hz-Q8_0.gguf"
TALKER_SHA="d54dbaf10591421fa764ed630d764efa717ae40cd959bd48c66d4eb1af226426"
TOKENIZER_SHA="1883beeed99348fc35e23dd225e9082f93f6f8c109330a33d935baa8acdbfd94"

OUT="${HOME}/CoopanionVoice/softvoice-mac"
MODELS_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:-}"; shift 2 ;;
    --models) MODELS_DIR="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "只能在 macOS 上运行本脚本" >&2
  exit 1
fi
if [ "$(uname -m)" != "arm64" ]; then
  echo "SoftVoice macOS 版仅支持 Apple Silicon（arm64），Intel Mac 不可用" >&2
  exit 1
fi
if [ "$(printf '%s' "$OUT" | LC_ALL=C tr -d '\040-\176' | wc -c | tr -d ' ')" != "0" ]; then
  echo "输出目录必须是纯英文/ASCII 路径：$OUT" >&2
  exit 1
fi
for tool in git cmake python3 curl shasum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "缺少命令 $tool；请先安装 Xcode 命令行工具（xcode-select --install）与 python3" >&2
    exit 1
  fi
done
if ! xcode-select -p >/dev/null 2>&1; then
  echo "未检测到 Xcode 命令行工具；请先运行 xcode-select --install" >&2
  exit 1
fi

mkdir -p "$OUT/native" "$OUT/models"
BUILD="$OUT/.build"
SRC="$BUILD/qwentts.cpp"
mkdir -p "$BUILD"

echo "==> 获取并构建 qwentts.cpp（Metal + QWEN_SHARED）"
if [ ! -d "$SRC/.git" ]; then
  git clone "$QWEN_REPO" "$SRC"
fi
git -C "$SRC" fetch --force origin "${QWEN_PR_REF}:refs/remotes/origin/metal-build"
git -C "$SRC" checkout -B metal-build origin/metal-build
if git -C "$SRC" cat-file -e "${QWEN_PINNED_COMMIT}^{commit}" 2>/dev/null; then
  git -C "$SRC" checkout "$QWEN_PINNED_COMMIT"
else
  echo "    提示：未找到固定提交 ${QWEN_PINNED_COMMIT}，使用 PR 分支当前提交 $(git -C "$SRC" rev-parse --short HEAD)"
fi
git -C "$SRC" submodule update --init --recursive
if [ ! -f "$SRC/buildmetal.sh" ]; then
  echo "qwentts.cpp 当前提交缺少 buildmetal.sh（PR #39 的 Metal 构建配方）；无法继续" >&2
  exit 1
fi
( cd "$SRC" && bash buildmetal.sh )
DYLIB="$(find "$SRC/build" -type f -name 'libqwen.dylib' -print -quit)"
if [ -z "$DYLIB" ] || [ ! -f "$DYLIB" ]; then
  echo "构建完成但没找到 libqwen.dylib，请检查上方 cmake 输出" >&2
  exit 1
fi
cp "$DYLIB" "$OUT/native/libqwen.dylib.new"
mv -f "$OUT/native/libqwen.dylib.new" "$OUT/native/libqwen.dylib"

echo "==> 准备 Q8 模型文件"
if [ -n "$MODELS_DIR" ]; then
  cp "$MODELS_DIR/$TALKER" "$OUT/models/$TALKER"
  cp "$MODELS_DIR/$TOKENIZER" "$OUT/models/$TOKENIZER"
else
  fetch_model() {
    local file="$1" sha="$2" dest="$OUT/models/$1" actual
    if [ -f "$dest" ]; then
      actual="$(shasum -a 256 "$dest" | awk '{print $1}')"
      if [ "$actual" = "$sha" ]; then
        echo "    已存在且校验通过：$file"
        return 0
      fi
      echo "    已有文件校验不符，重新下载：$file"
      rm -f "$dest"
    fi
    echo "    下载 $file（约 1.3 GB 以内）…"
    curl -fL --retry 3 -o "$dest.part" \
      "https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/${MODEL_REV}/${file}"
    mv "$dest.part" "$dest"
  }
  fetch_model "$TALKER" "$TALKER_SHA"
  fetch_model "$TOKENIZER" "$TOKENIZER_SHA"
fi
verify_sha() {
  local file="$1" expected="$2" actual
  actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  if [ "$actual" != "$expected" ]; then
    echo "$file 的 SHA256 不符（期望 $expected，实际 $actual）；请删除后重试或检查 --models 目录" >&2
    exit 1
  fi
}
verify_sha "$OUT/models/$TALKER" "$TALKER_SHA"
verify_sha "$OUT/models/$TOKENIZER" "$TOKENIZER_SHA"

echo "==> 创建 Python 环境（numpy + soundfile）"
if [ ! -x "$OUT/python/bin/python3" ]; then
  python3 -m venv "$OUT/python"
fi
"$OUT/python/bin/python3" -m pip install --upgrade pip
"$OUT/python/bin/python3" -m pip install numpy soundfile

echo "==> 写入 native-runtime.json"
"$OUT/python/bin/python3" - "$OUT" "$TALKER" "$TOKENIZER" <<'PY'
import hashlib
import json
import sys
from pathlib import Path

out = Path(sys.argv[1]).resolve()
talker, tokenizer = sys.argv[2], sys.argv[3]

def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()

cfg = {
    "dylib": "native/libqwen.dylib",
    "dylibSha256": sha256(out / "native" / "libqwen.dylib"),
    "model": f"models/{talker}",
    "modelSha256": sha256(out / "models" / talker),
    "codec": f"models/{tokenizer}",
    "codecSha256": sha256(out / "models" / tokenizer),
    "kvContext": 1024,
    "compactGraphs": True,
    "streamTextEmbedding": True,
    "adaptiveKv": True,
}
(out / "native-runtime.json").write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
print("    wrote", out / "native-runtime.json")
PY

echo
echo "SoftVoice macOS 运行时已就绪：$OUT"
echo "在 Coopanion 插件「语音 → SoftVoice 完整运行时目录」选择该目录即可（构建缓存留在 $BUILD，可删除）。"
