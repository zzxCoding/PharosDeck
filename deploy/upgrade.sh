#!/usr/bin/env bash
# 只支持已验证的来源版本，回退时从本次升级的快照读取原版本。
set -euo pipefail
umask 077
fail() { echo "错误：$*" >&2; exit 1; }
[[ $# == 2 ]] || fail "用法：./upgrade.sh check|apply|rollback 原部署目录"
action=$1
kit=$(cd "$(dirname "$0")" && pwd -P)
root=$(cd "$2" && pwd -P)
release="$kit/release"
version=0.1.7
snapshot="$root/.sr-rollback-before-$version"
work="$root/.sr-upgrade.lock"
project=${SR_PROJECT:-service-router}
unset SR_BIND_IP SR_HTTPS_PORT SR_IMAGE SR_BASE_DIR
case "$action" in check|apply|rollback) ;; *) fail "仅支持 check、apply 或 rollback。" ;; esac

digest() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}
compose() { docker compose -p "$project" -f compose.yaml "$@"; }
# 程序文件和停服后的 SQLite 快照分开保存，原配置和密钥留在现场。
files=(images/image.id images/image.tag images/service-router.tar sbom/debian.tsv sbom/npm.cdx.json
       bin/sr-ops.sh runtime.txt README.md compose.yaml SHA256SUMS)
database=service-router.db
db_files=("$database" "$database-wal" "$database-shm" "$database-journal")

check_db_snapshot() {
  local src=$1
  if [[ ! -s "$src/$database" || -L "$src/$database" ]]; then
    echo "SQLite 快照缺失。" >&2
    return 1
  fi
  (cd "$src" && digest -c database.sha256) || return 1
  # 回退需要对应的主密钥。密钥指纹出错时在停服前中止。
  digest -c "$src/master-key.sha256"
}

cd "$root"
[[ "$root" != / && "$root" != "$kit" && "$root" != "$release" ]] || fail "请指定已有部署目录。"
for dir in images sbom bin config secrets data backup; do
  [[ -d "$dir" && ! -L "$dir" ]] || fail "缺少原部署目录或发现符号链接 ${dir}。"
done
for f in "${files[@]}" deploy.sh config.example.yaml; do
  [[ -s "$f" && ! -L "$f" ]] || fail "缺少原部署文件或发现符号链接 ${f}。"
done
[[ ! -e "$work" ]] || fail "已有维护操作或中断记录，请检查 ${work}。"
echo "检查升级包和当前安装 $root"
(cd "$kit" && digest -c SHA256SUMS)
(cd "$release" && digest -c SHA256SUMS)
[[ $(cat "$release/images/image.tag") == "service-router:$version" ]] || fail "升级包版本与脚本不匹配。"
current=$(cat images/image.tag)
if [[ "$action" == rollback ]]; then
  [[ "$current" == "service-router:$version" ]] || fail "只能从 ${version} 回退，当前为 ${current}。"
  [[ -d "$snapshot" && ! -L "$snapshot" ]] || fail "未找到原版本快照。"
  (cd "$snapshot" && digest -c snapshot.sha256)
  check_db_snapshot "$snapshot/database"
  previous=$(cat "$snapshot/images/image.tag")
  from=$version
  to=${previous#service-router:}
  source_dir=$snapshot
else
  previous=$current
  from=${current#service-router:}
  to=$version
  source_dir=$release
fi
case "$previous" in
  service-router:0.1.0|service-router:0.1.1|service-router:0.1.2|service-router:0.1.3|service-router:0.1.4|service-router:0.1.5|service-router:0.1.6) ;;
  *) fail "需要从 0.1.0 至 0.1.6 升级，检测到原版本 ${previous}。" ;;
esac
if [[ "$action" != rollback ]]; then
  [[ ! -e "$snapshot" && ! -L "$snapshot" ]] || fail "原版本快照已存在，请核查安装状态。"
fi
[[ $(cat "$source_dir/images/image.tag") == "service-router:$to" ]] || fail "目标镜像标签无效。"

# 允许现场调整网络、证书和资源配置，但不接管其他 Compose 项目。
[[ $(compose config --services) == service-router && $(compose config --images) == "service-router:$from" ]] ||
  fail "仅支持原单服务 Compose 部署，请核对 compose.yaml 和镜像版本。"
cid=$(compose ps -aq service-router)
running=false
check_data_mount() {
  local destination
  destination=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Type}} {{.Source}}{{end}}{{end}}' "$1")
  [[ "$destination" == "bind $root/data" ]] || fail "容器的 SQLite 目录必须挂载到原部署目录的 data/。"
}
if [[ -n "$cid" ]]; then
  owner=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$cid")
  [[ "$owner" == "$root" ]] || fail "项目 $project 属于其他目录 ${owner}，请核对 SR_PROJECT。"
  [[ $(docker inspect -f '{{.Image}}' "$cid") == "$(cat images/image.id)" ]] || fail "现有容器与原镜像不一致。"
  check_data_mount "$cid"
  running=$(docker inspect -f '{{.State.Running}}' "$cid")
elif [[ -n $(docker ps -aq --filter "label=com.docker.compose.project.working_dir=$root") ]]; then
  fail "此目录已有其他项目，请指定正确的 SR_PROJECT。"
fi
report=$(./deploy.sh check)
[[ "$report" == *"\"appVersion\": \"$from\""* && "$report" == *'"recoveryMode": false'* ]] ||
  fail "当前服务处于恢复模式或应用版本异常。"
# 检查归档，确保将来在没有旧镜像缓存时也可以回退。
grep '  images/service-router.tar$' SHA256SUMS | digest -c -
expected_id=$(cat "$source_dir/images/image.id")
local_id=$(docker image inspect "service-router:$to" --format '{{.Id}}' 2>/dev/null || true)
[[ -z "$local_id" || "$local_id" == "$expected_id" ]] || fail "本机已有内容不同的 service-router:${to}，未覆盖。"
echo "检查通过，项目 ${project}，版本 $from → ${to}。"
if [[ "$action" == check ]]; then exit 0; fi

# 所有耗时的镜像导入与文件准备都在停服之前完成。
docker image load -i "$source_dir/images/service-router.tar"
actual=$(docker image inspect "service-router:$to" --format '{{.Id}} {{.Os}}/{{.Architecture}}')
[[ "$actual" == "$expected_id linux/amd64" ]] || fail "导入的镜像标识或架构异常。"
mkdir "$work" || fail "无法取得维护锁。"
before="$work/before"
next="$work/next"
maintenance=false
switching=false
database_switching=false

move_files() {
  local src=$1 item
  for item in "${files[@]}"; do
    mv -f "$src/$item" "$item" || return 1
  done
}

capture_database() {
  local destination=$1 item
  local copied=()
  mkdir "$destination"
  for item in "${db_files[@]}"; do
    if [[ -e "data/$item" || -L "data/$item" ]]; then
      [[ -f "data/$item" && ! -L "data/$item" ]] || fail "SQLite 文件路径异常 data/$item。"
      cp -p "data/$item" "$destination/$item"
      copied+=("$item")
    fi
  done
  [[ -s "$destination/$database" ]] || fail "原数据库文件缺失。"
  (cd "$destination" && digest "${copied[@]}" > database.sha256)
  digest secrets/master-key > "$destination/master-key.sha256"
  check_db_snapshot "$destination"
}

restore_database() {
  local source=$1 staging item
  check_db_snapshot "$source" || return 1
  staging=$(mktemp -d "$work/restore.XXXXXXXX") || return 1
  for item in "${db_files[@]}"; do
    if [[ -f "$source/$item" ]]; then cp -p "$source/$item" "$staging/$item" || return 1; fi
  done
  # 清理当前版本的旁路文件，避免旧数据库读取另一版本的 WAL。
  for item in "${db_files[@]}"; do
    if [[ -f "$staging/$item" ]]; then
      mv -f "$staging/$item" "data/$item" || return 1
    elif [[ -e "data/$item" ]]; then
      mv -f "data/$item" "$staging/replaced-$item" || return 1
    fi
  done
}

finish() {
  local status=$?
  trap - EXIT INT TERM HUP
  if $maintenance; then
    echo "本次切换未完成，正在恢复 ${from}。" >&2
    if $switching; then
      compose stop service-router || { echo "无法停止目标容器，请检查 $work" >&2; exit 1; }
      move_files "$before" || { echo "恢复文件失败，请保留 $work 并人工检查。" >&2; exit 1; }
    fi
    if $database_switching; then
      restore_database "$before/database" || { echo "恢复数据库失败，请保留 $work 并人工检查。" >&2; exit 1; }
    fi
    if [[ "$running" == true ]]; then
      ./deploy.sh up || { echo "原版本启动失败，请保留 $work 并核对日志。" >&2; exit 1; }
    fi
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM HUP

[[ $(cat images/image.tag) == "service-router:$from" ]] || fail "安装版本刚刚发生变化，请重新检查。"

for stage in "$before" "$next"; do mkdir -p "$stage"/{images,sbom,bin}; done
for item in "${files[@]}"; do
  cp -p "$item" "$before/$item"
  cp -p "$source_dir/$item" "$next/$item"
done
(cd "$before" && digest "${files[@]}" > snapshot.sha256)
# 仅替换 image 行的标签，原样保留端口、协议、网络、挂载和其他参数。
sed -E "s|^([[:space:]]*image:[[:space:]]*['\"]?)service-router:[0-9.]+|\1service-router:$to|" compose.yaml > "$next/compose.yaml"
cp -p deploy.sh config.example.yaml "$next/"
(
  cd "$next"
  digest README.md runtime.txt deploy.sh compose.yaml config.example.yaml bin/* images/* sbom/* > SHA256SUMS
)
target=$(docker compose -p "$project" --project-directory "$root" -f "$next/compose.yaml" config --images)
[[ "$target" == "service-router:$to" ]] || fail "无法安全替换镜像标签。"

echo "开始维护，停止写入并生成加密备份。"
maintenance=true
if [[ "$running" == true ]]; then compose stop service-router; fi
./deploy.sh backup
capture_database "$before/database"
switching=true
move_files "$next"
database_switching=true
if [[ "$action" == rollback ]]; then
  echo "正在还原升级前数据库，回退前的数据已加密备份到 backup/。"
  restore_database "$snapshot/database"
fi
./deploy.sh up
new_cid=$(compose ps -q service-router)
check_data_mount "$new_cid"
[[ $(docker inspect -f '{{.Image}} {{.State.Health.Status}}' "$new_cid") == "$expected_id healthy" ]] ||
  fail "新容器镜像或就绪状态异常。"
if [[ "$action" == apply ]]; then
  mv "$before" "$snapshot"
else
  mv "$snapshot" "$work/used-snapshot"
fi
maintenance=false
echo "版本已切换为 ${to}，请刷新页面并核对业务功能。"
