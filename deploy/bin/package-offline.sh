#!/usr/bin/env bash
set -euo pipefail
umask 022
export COPYFILE_DISABLE=1
cd "$(dirname "$0")/../.."

version=$(node -p 'require("./package.json").version')
node_version=$(cat .nvmrc)
platform=linux/amd64
upgrade=false
if [[ ${1:-} == --upgrade ]]; then
  upgrade=true
  shift
  grep -Fxq "version=$version" deploy/upgrade.sh || { echo "升级脚本与应用版本不一致。" >&2; exit 1; }
fi
[[ "${1:-$version}" == "$version" && "${2:-$platform}" == "$platform" ]] || {
  echo "当前版本仅支持 $version ${platform}。" >&2; exit 1;
}
[[ $(node -p 'process.versions.node') == "$node_version" ]] || {
  echo "请按 .nvmrc 切换至 Node.js ${node_version}。" >&2; exit 1;
}

name="service-router-$version-linux-amd64"
if $upgrade; then name="service-router-$version-upgrade-linux-amd64"; fi
revision=$(git rev-parse --verify HEAD 2>/dev/null || echo unknown)
if [[ "$revision" != unknown && -n $(git status --porcelain -- apps packages tools deploy Dockerfile package.json package-lock.json tsconfig.base.json .nvmrc) ]]; then
  revision="$revision-dirty"
fi
image="service-router:$version"
base="${NODE_IMAGE:-node:$node_version-bookworm-slim}"
out="$PWD/dist-offline"
mkdir -p "$out"
work=$(mktemp -d "$out/.stage.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
build="$work/service-router"
app="$work/context/app"
bundle="$work/$name"
if $upgrade; then bundle="$bundle/release"; fi
mkdir -p "$bundle/images" "$bundle/sbom" "$bundle/bin" "$build" "$app"

digest() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

# 从白名单路径创建干净的构建目录，不读取开发环境的数据库、凭据和 .env。
cp package.json package-lock.json tsconfig.base.json "$build"
for dir in apps/server apps/web packages/contracts tools; do
  mkdir -p "$build/$dir"
  cp "$dir/package.json" "$dir/tsconfig.json" "$build/$dir/"
  cp -R "$dir/src" "$build/$dir/"
done
cp apps/web/index.html apps/web/vite.config.ts "$build/apps/web/"
if [[ -d apps/web/public ]]; then
  cp -R apps/web/public "$build/apps/web/"
fi
cp -R apps/server/test "$build/apps/server/"
(
  cd "$build"
  npm ci --prefer-offline --ignore-scripts --no-audit --no-fund
  npm run build
  npm sbom --offline --omit=dev --sbom-format=cyclonedx > "$bundle/sbom/npm.cdx.json"
  npm ci --offline --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund \
    -w @service-router/server -w @service-router/tools -w @service-router/contracts

  # 当前部署依赖为纯 JS。若引入原生扩展或嵌套依赖，拒绝跨架构直接复制。
  if [[ -n $(find node_modules -name '*.node' -print -quit) || -d apps/server/node_modules \
    || -d tools/node_modules || -d packages/contracts/node_modules ]]; then
    echo "发现原生或嵌套依赖，请先核对 Linux AMD64 镜像构建方式。" >&2; exit 1
  fi
  cp package.json "$app/"
  mv node_modules "$app/"
  for dir in apps/server packages/contracts tools; do
    mkdir -p "$app/$dir/dist"
    cp "$dir/package.json" "$app/$dir/"
  done
  mkdir -p "$app/apps/web"
  cp -R apps/web/dist "$app/apps/web/"
  cp -R apps/server/dist/src "$app/apps/server/dist/"
  cp -R packages/contracts/dist "$app/packages/contracts/"
  cp tools/dist/cli.js "$app/tools/dist/"
  find "$app/apps/server" "$app/packages" -type f \( -name '*.map' -o -name '*.d.ts' \) -delete
)

# 打包机可以预载官方基础镜像，目标内网只执行镜像导入。
if ! docker image inspect "$base" >/dev/null 2>&1; then
  docker pull --platform "$platform" "$base"
fi
[[ $(docker image inspect "$base" --format '{{.Os}}/{{.Architecture}}') == "$platform" ]] || {
  echo "基础镜像应为 ${platform}。" >&2; exit 1;
}
docker build --platform "$platform" --network none --pull=false --target offline \
  --label "org.opencontainers.image.revision=$revision" --label "org.opencontainers.image.version=$version" \
  --build-arg NODE_IMAGE="$base" --provenance=false --load -f Dockerfile -t "$image" "$work/context"
run=(docker run --rm --pull never --platform "$platform" --network none --read-only "$image")
"${run[@]}" node tools/dist/cli.js help >/dev/null
"${run[@]}" dpkg-query -W > "$bundle/sbom/debian.tsv"
"${run[@]}" node -e 'console.log(process.platform,process.arch,process.version,"SQLite",process.versions.sqlite)' > "$bundle/runtime.txt"
docker image inspect "$base" --format '{{.Id}}' >> "$bundle/runtime.txt"
printf 'Service Router %s\nGit %s\n' "$version" "$revision" >> "$bundle/runtime.txt"
docker image inspect "$image" --format '{{.Id}}' > "$bundle/images/image.id"
printf '%s\n' "$image" > "$bundle/images/image.tag"
docker image save -o "$bundle/images/service-router.tar" "$image"

cp deploy/{deploy.sh,config.example.yaml,README.md} "$bundle/"
cp deploy/bin/sr-ops.sh "$bundle/bin/"
sed "s|^    image: .*|    image: $image|" deploy/compose.yaml > "$bundle/compose.yaml"
chmod +x "$bundle/deploy.sh" "$bundle/bin/sr-ops.sh"
(
  cd "$bundle"
  digest README.md runtime.txt deploy.sh compose.yaml config.example.yaml bin/* images/* sbom/* > SHA256SUMS
)
if $upgrade; then
  cp deploy/upgrade.sh "$work/$name/"
  cp deploy/UPGRADE.md "$work/$name/README.md"
  chmod +x "$work/$name/upgrade.sh"
  (cd "$work/$name" && digest README.md upgrade.sh release/SHA256SUMS > SHA256SUMS)
fi
(
  cd "$work"
  # 在 Linux 上由 root 解压时，不继承制包机的用户、组和扩展属性。
  if tar --version | grep -q bsdtar; then
    tar -czf "$name.tar.gz" --uid 0 --gid 0 --uname root --gname root --no-xattrs "$name"
  else
    tar -czf "$name.tar.gz" --owner=0 --group=0 --numeric-owner "$name"
  fi
  digest "$name.tar.gz" > "$name.tar.gz.sha256"
  mv "$name.tar.gz" "$name.tar.gz.sha256" "$out/"
)
echo "离线部署包已生成 $out/$name.tar.gz"
