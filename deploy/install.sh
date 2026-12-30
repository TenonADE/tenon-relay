#!/bin/sh
# 可以在检出目录内执行，或者从官方仓库通过管道执行。
set -eu
umask 077

fail() { echo "$1" >&2; exit 1; }
compose() {
  docker compose -p tenon-relay --env-file relay.env -f deploy/compose.yaml -f deploy/compose.https.yaml "$@"
}

install_relay() {
  [ "$(uname -s)" = Linux ] || fail "需要支持主机网络的 Linux 服务器。"
  [ "$#" = 1 ] || fail "用法：sh deploy/install.sh relay.example.com"
  domain=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  case "$domain" in *[!a-z0-9.-]*|'') fail "请填写公网域名，不要带协议、端口或路径。" ;; esac
  [ "${#domain}" -le 253 ] && printf '%s\n' "$domain" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$' || fail "需要有效的公网域名。"
  for cmd in docker curl openssl tar; do command -v "$cmd" >/dev/null || fail "请先安装 $cmd。"; done
  docker compose version >/dev/null || fail "需要 Docker Compose v2 或更新版本。"
  docker info >/dev/null || fail "请先确认当前用户可以使用 Docker。"
  dir=${TENON_RELAY_DIR:-"$HOME/.local/share/tenon-relay"}
  case "$dir" in /*) ;; *) fail "TENON_RELAY_DIR 必须是绝对路径。" ;; esac
  [ ! -L "$dir" ] || fail "不覆盖已有的目录链接。"
  if [ ! -d "$dir" ]; then
    if docker container inspect tenon-relay >/dev/null 2>&1 || docker volume inspect tenon-relay_relay-data >/dev/null 2>&1; then
      fail "发现其他中继容器或数据卷，请使用原安装目录。"
    fi
    mkdir -p "$(dirname "$dir")"
    stage=$(mktemp -d "$dir.setup.XXXXXXXX")
    trap 'rm -rf "$stage"' EXIT
    trap 'exit 1' INT TERM HUP
    src="$stage/source"
    mkdir "$src"
    case "$0" in
      */install.sh|install.sh)
        from=$(cd "$(dirname "$0")/.." && pwd)
        for entry in .dockerignore Dockerfile package.json pnpm-lock.yaml tsconfig.json src admin LICENSE NOTICE deploy; do
          cp -R "$from/$entry" "$src/"
        done ;;
      *)
        curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 2 \
          https://codeload.github.com/TenonADE/tenon-relay/tar.gz/refs/heads/main -o "$stage/source.tgz"
        tar -xzf "$stage/source.tgz" --strip-components=1 -C "$src" ;;
    esac
    [ -f "$src/deploy/compose.https.yaml" ] && [ -f "$src/src/invite.ts" ] || fail "中继源码缺少一行部署支持。"
    # Docker COPY 的文件归 root，运行服务的 node 用户仍须能读这些非私密文件。
    chmod -R a+rX "$src/admin"
    chmod 644 "$src/package.json" "$src/LICENSE" "$src/NOTICE" "$src/deploy/Caddyfile.auto"
    # 只在全新安装时生成。密钥不出现在外部命令的参数和构建上下文中。
    set +x
    admin=$(openssl rand -hex 32)
    [ "${#admin}" = 64 ] || fail "无法生成管理凭据。"
    (
      set -C
      {
        printf 'TENON_RELAY_DOMAIN=%s\nTENON_RELAY_ADMIN_TOKEN=%s\n' "$domain" "$admin"
        grep -vE '^TENON_RELAY_(ADMIN_TOKEN|DOMAIN)=' "$src/deploy/relay.env.example"
      } > "$src/relay.env"
    )
    unset admin
    chmod 600 "$src/relay.env"
    chmod 700 "$src" "$src/deploy/tenon-relay"
    printf '%s\n' "$domain" > "$src/.tenon-relay"
    mv -T "$src" "$dir"
  fi
  cd "$dir"
  [ -f .tenon-relay ] && [ "$(cat .tenon-relay)" = "$domain" ] && [ ! -L relay.env ] && [ -f relay.env ] &&
    [ "$(stat -c '%a:%u' relay.env)" = "600:$(id -u)" ] && grep -Fxq "TENON_RELAY_DOMAIN=$domain" relay.env ||
    fail "目录、域名或 relay.env 权限不匹配，未覆盖。请检查 $dir。"
  unset TENON_RELAY_DOMAIN
  compose config -q
  echo "正在启动中继和 HTTPS，需开放 TCP 80、443 和 UDP 3478。"
  first=0
  if [ -f .ready ]; then
    compose up -d
  else
    first=1
    compose up -d --build
  fi
  tries=0
  until [ "$(curl -q -fsS --max-time 5 --proto '=https' "https://$domain/healthz" 2>/dev/null || :)" = ok ]; do
    tries=$((tries+1))
    [ "$tries" -lt 30 ] || fail "HTTPS 检查未通过。请检查 DNS、端口、证书和容器日志后重试，配置和数据已保留。"
    sleep 3
  done
  # 仅首次通过健康检查时在终端显示凭据，重跑和重定向都不输出密钥。
  if [ "$first" = 1 ]; then (set -C; : > .ready); fi
  shortcut="$HOME/.local/bin/tenon-relay"
  tool="$dir/deploy/tenon-relay"
  mkdir -p "$HOME/.local/bin"
  if [ ! -e "$shortcut" ] && [ ! -L "$shortcut" ]; then ln -s "$tool" "$shortcut"; fi
  if [ "$(readlink "$shortcut" || :)" = "$tool" ]; then
    tool="$shortcut"
    if [ "$(command -v tenon-relay || :)" = "$shortcut" ]; then tool=tenon-relay; fi
  fi
  printf '\n✓ Tenon 中继部署成功\n\n中继地址    wss://%s\n' "$domain"
  result=0
  if [ "$first" = 1 ] && [ -t 1 ]; then
    ./deploy/tenon-relay admin
    printf '\n── 连接你的电脑 ──\n\n'
    if ! compose exec -T relay node dist/invite.js --bootstrap; then
      echo "首次接入凭据未生成，请检查管理服务后用下方命令重新生成。" >&2
      result=1
    fi
  else
    ./deploy/tenon-relay admin --url-only
    if [ "$first" = 1 ]; then echo "输出没有连接终端，已跳过初始凭据。请在服务器的私有终端运行下方命令。"; fi
  fi
  printf '\n── 常用命令 ──\n\n'
  printf '查看管理后台及密钥    %s admin\n生成新的接入凭据      %s invite\n' "$tool" "$tool"
  return "$result"
}
install_relay "$@"
