#!/usr/bin/env bash
set -euo pipefail

IMAGE="${SR_IMAGE:-service-router:0.1.7}"
BASE_DIR="${SR_BASE_DIR:-$(cd "$(dirname "$0")/.." && pwd -P)}"

# 仅在创建新密钥时放开必要目录，日常自检和备份只读挂载密钥。
config_mode=ro
key_mode=ro
case "${1:-}" in
  init)
    key_mode=rw
    if [[ " $* " == *" --generate-backup-key "* ]]; then config_mode=rw; fi
    ;;
  rotate-master-key) key_mode=rw ;;
esac

for dir in data backup config secrets; do
  [[ -d "$BASE_DIR/$dir" ]] || { echo "缺少部署目录 $dir" >&2; exit 1; }
done

# 维护命令不使用网络，也不让 Docker 日志记录激活码或备份私钥。
exec docker run --rm --platform linux/amd64 --pull never \
  --network none --log-driver none \
  --user 10001:10001 --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -v "$BASE_DIR/data:/app/data:rw" \
  -v "$BASE_DIR/backup:/app/backup:rw" \
  -v "$BASE_DIR/config:/app/config:$config_mode" \
  -v "$BASE_DIR/secrets:/run/secrets:$key_mode" \
  "$IMAGE" node /app/tools/dist/cli.js "$@"
