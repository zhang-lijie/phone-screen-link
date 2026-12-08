#!/bin/sh
# One-click bootstrap for phone-screen-link (Linux x64 / macOS arm64).
# Two modes:
#   1. Run next to installer/server.py (extracted release): start the wizard here.
#   2. Downloaded alone via curl: fetch the release tarball into the fixed
#      install dir and start the wizard there.
set -eu

INSTALL_DIR="$HOME/.local/share/phone-screen-link"
RELEASE_VERSION="1.3.0"
RELEASE_URL="${PHONE_SCREEN_LINK_RELEASE_URL:-https://github.com/zhang-lijie/phone-screen-link/releases/download/v${RELEASE_VERSION}/phone-screen-link-${RELEASE_VERSION}.tar.gz}"
RELEASE_SHA256="${PHONE_SCREEN_LINK_RELEASE_SHA256:-ab418f44dc4c97bc045272d3c95ec408fcf8dc03658bbe12694532300c3d582a}"
DRY_RUN="${PHONE_SCREEN_LINK_DRY_RUN:-0}"

OS=$(uname -s)
ARCH=$(uname -m)
case "$OS" in
  Linux)
    case "$ARCH" in
      x86_64|amd64) ;;
      *) echo "仅支持 Linux x64；当前架构: $ARCH" >&2; exit 1 ;;
    esac ;;
  Darwin)
    case "$ARCH" in
      arm64) ;;
      *) echo "macOS 仅支持 Apple Silicon (arm64)，不支持 Intel (x64)；当前架构: $ARCH" >&2; exit 1 ;;
    esac ;;
  *)
    echo "仅支持 Linux x64 与 macOS arm64；当前系统: $OS" >&2
    exit 1 ;;
esac

if ! command -v python3 >/dev/null 2>&1; then
  echo "需要 python3（安装向导用它启动本地服务）。请先安装 python3。" >&2
  exit 1
fi

echo "安装目录: $INSTALL_DIR"

if [ "$DRY_RUN" = "1" ]; then
  echo "dry-run: 跳过实际执行"
  exit 0
fi

# Mode 1: running from an extracted project (has installer/server.py beside us).
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -f "$SCRIPT_DIR/installer/server.py" ]; then
  cd "$SCRIPT_DIR"
  exec python3 installer/server.py
fi

# Mode 2: downloaded alone. Use the existing install if present; else fetch.
if [ -f "$INSTALL_DIR/installer/server.py" ]; then
  cd "$INSTALL_DIR"
  exec python3 installer/server.py
fi

echo "首次安装，正在下载 $RELEASE_URL" >&2
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$RELEASE_URL" -o "$TMP/pkg.tar.gz"
elif command -v wget >/dev/null 2>&1; then
  wget -q "$RELEASE_URL" -O "$TMP/pkg.tar.gz"
else
  echo "需要 curl 或 wget 下载安装包。" >&2
  exit 1
fi
mkdir -p "$TMP/extract"

# Verify the download before extracting or copying anything. The pinned hash
# belongs to the release above; env overrides are for local testing only.
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL=$(sha256sum "$TMP/pkg.tar.gz" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL=$(shasum -a 256 "$TMP/pkg.tar.gz" | awk '{print $1}')
else
  echo "需要 sha256sum 或 shasum 校验安装包。" >&2
  exit 1
fi
if [ "$ACTUAL" != "$RELEASE_SHA256" ]; then
  echo "安装包校验失败：期望 ${RELEASE_SHA256}，实际 ${ACTUAL}" >&2
  exit 1
fi

tar xzf "$TMP/pkg.tar.gz" -C "$TMP/extract"
SRC=$(find "$TMP/extract" -mindepth 1 -maxdepth 1 -type d | head -n 1)
[ -n "$SRC" ] || { echo "安装包中没有找到项目目录。" >&2; exit 1; }
mkdir -p "$INSTALL_DIR"
cp -R "$SRC"/. "$INSTALL_DIR"/
chmod +x "$INSTALL_DIR/install.sh" 2>/dev/null || true
cd "$INSTALL_DIR"
exec python3 installer/server.py
