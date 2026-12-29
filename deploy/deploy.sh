#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
root=$(pwd -P)
image=$(cat images/image.tag)
project=${SR_PROJECT:-service-router}
export SR_IMAGE="$image" SR_BASE_DIR="$root"

fail() { echo "错误：$*" >&2; exit 1; }

verify() {
  if command -v sha256sum >/dev/null; then
    sha256sum -c SHA256SUMS
  else
    shasum -a 256 -c SHA256SUMS
  fi
}

compose() {
  docker compose -p "$project" -f compose.yaml "$@"
}

check_image() {
  local actual
  actual=$(docker image inspect "$image" --format '{{.Id}} {{.Os}}/{{.Architecture}}')
  [[ "$actual" == "$(cat images/image.id) linux/amd64" ]] || fail "镜像标识或平台与本包不匹配。"
}

load_image() {
  verify
  local old
  old=$(docker image inspect "$image" --format '{{.Id}}' 2>/dev/null || true)
  if [[ -n "$old" && "$old" != "$(cat images/image.id)" ]]; then
    fail "本机已有同名但内容不同的镜像 ${image}，请先核对并保留原镜像。"
  fi
  docker image load -i images/service-router.tar
  check_image
}

check_installation() {
  check_image
  for file in .env config/config.yaml config/backup-recipient.pub data/service-router.db \
    secrets/tls.crt secrets/tls.key secrets/master-key; do
    [[ -s "$file" && ! -L "$file" ]] || fail "缺少安装文件或路径异常 ${file}，请检查挂载，勿重复初始化。"
  done
  bin/sr-ops.sh check
}

start_service() {
  check_installation
  compose up -d --pull never --no-build --wait --wait-timeout 90
  compose ps
}

# 限定一个明确的 IPv4 地址，避免误绑定所有网卡。
validate_endpoint() {
  local ip=$1 port=$2 octet
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && "$ip" != 0.0.0.0 ]] || fail "请填写本机 IPv4 地址。"
  local IFS=.
  for octet in $ip; do
    [[ "$octet" == 0 || "$octet" != 0* ]] || fail "IPv4 地址无效。"
    (( octet <= 255 )) || fail "IPv4 地址无效。"
  done
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] || fail "端口格式无效。"
  (( port <= 65535 )) || fail "端口范围为 1 到 65535。"
}

prepare_tls() {
  local ip=$1
  if [[ -e secrets/tls.crt || -e secrets/tls.key ]]; then
    [[ -s secrets/tls.crt && -s secrets/tls.key ]] || fail "请同时提供完整的 tls.crt 和 tls.key。"
    return
  fi
  command -v openssl >/dev/null || fail "生成测试证书需要 OpenSSL，也可以自行提供证书和私钥。"
  echo "生成有效期 365 天的自签名测试证书，正式部署请换用内网 CA 签发的证书。"
  openssl req -newkey rsa:3072 -nodes -x509 -sha256 -days 365 \
    -keyout secrets/tls.key -out secrets/tls.crt -config <(cat <<EOF
[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = $ip
[ext]
subjectAltName = IP:$ip,DNS:localhost
basicConstraints = critical,CA:FALSE
extendedKeyUsage = serverAuth
keyUsage = critical,digitalSignature,keyEncipherment
EOF
  )
}

install_new() {
  local ip=${1:-127.0.0.1} port=${2:-8443} existing
  validate_endpoint "$ip" "$port"
  if [[ $(uname -s) == Linux && $EUID != 0 && $EUID != 10001 ]]; then
    fail "首次安装需要设置数据目录的属主，请使用 sudo ./deploy.sh install $ip ${port}。"
  fi
  [[ ! -e .env && ! -L .env ]] || fail "已存在 .env，拒绝重复安装。已有实例请执行 ./deploy.sh up。"
  for dir in data backup config; do
    [[ ! -e "$dir" && ! -L "$dir" ]] || fail "已存在 ${dir}，请使用全新解压目录。"
  done
  [[ ! -L secrets && ! -L secrets/tls.key && ! -L secrets/tls.crt ]] || fail "证书路径不允许符号链接。"
  if [[ -d secrets ]]; then
    existing=$(find secrets -mindepth 1 ! -name tls.crt ! -name tls.key -print -quit)
    [[ -z "$existing" ]] || fail "首次安装的 secrets 目录只允许预置 TLS 证书和私钥。"
  fi
  docker compose version
  compose up --help | grep -q -- '--wait-timeout' || fail "请使用支持 up --wait-timeout 的 Docker Compose 插件。"
  existing=$(compose ps -aq)
  [[ -z "$existing" ]] || fail "已存在同名 Compose 项目 ${project}，拒绝替换。"
  load_image
  mkdir -p secrets
  prepare_tls "$ip"
  mkdir data backup config
  cp config.example.yaml config/config.yaml
  chmod 700 data backup config secrets
  chmod 600 config/config.yaml secrets/tls.crt secrets/tls.key
  # Linux 宿主机将新目录交给容器的非特权用户，不递归修改已有路径。
  if [[ $(uname -s) == Linux ]]; then
    chown 10001:10001 data backup config secrets config/config.yaml secrets/tls.crt secrets/tls.key
  fi
  printf 'SR_BIND_IP=%s\nSR_HTTPS_PORT=%s\n' "$ip" "$port" > .env
  compose config -q
  echo "请在私密终端保存下方一次性激活码和备份解密私钥，不要将输出发送到共享日志。"
  bin/sr-ops.sh init --generate-backup-key
  start_service
  echo "服务已就绪，请访问 https://$ip:$port 并使用 admin 在「账号激活」设置密码。"
}

# 端口配置只从当前包目录中的 .env 读取。
unset SR_BIND_IP SR_HTTPS_PORT
case "${1:-help}" in
  verify) verify ;;
  load) load_image ;;
  install) shift; install_new "$@" ;;
  up) start_service ;;
  check) check_installation ;;
  backup) check_installation; bin/sr-ops.sh backup ;;
  status) compose ps -a ;;
  logs) compose logs --tail 100 ;;
  down) compose down ;;
  *) echo "用法：./deploy.sh install [本机IPv4] [端口] | verify | load | up | check | backup | status | logs | down"; exit 2 ;;
esac
