#!/bin/sh
set -eu

# Bind mounts are created by the Docker daemon as root:root while the application runs as uid 1000,
# so a plain ./dir:/app/data/... mount makes every write fail with EACCES. Take ownership of the
# data directories first, then drop privileges (the same pattern the official postgres/redis
# images use). Nothing is skipped or tolerated: if a directory cannot be made writable the
# container stops here instead of starting with a broken backup feature.
if [ "$(id -u)" = "0" ]; then
  for directory in "${APP_STATE_DIR:-/app/data/backup-control}" "${ICON_CACHE_DIR:-/app/data/site-icons}" "${ICON_UPLOAD_DIR:-/app/data/icon-uploads}"; do
    if ! mkdir -p "$directory"; then
      echo "start-api: 无法创建数据目录 $directory，容器停止。" >&2
      exit 1
    fi
    if [ "$(stat -c %u "$directory")" != "1000" ] || [ "$(stat -c %g "$directory")" != "1000" ]; then
      echo "start-api: 修正数据目录属主 $directory -> 1000:1000"
      if ! chown -R 1000:1000 "$directory"; then
        echo "start-api: 无法修改 $directory 的属主（只读挂载、NFS root_squash 或 SELinux 标签？），容器停止。" >&2
        exit 1
      fi
    fi
  done
  if ! command -v gosu >/dev/null 2>&1; then
    echo "start-api: 镜像缺少 gosu，无法降权到 uid 1000，容器停止。" >&2
    exit 1
  fi
  export HOME=/home/node
  exec gosu 1000:1000 "$0" "$@"
fi

if [ -z "${DATABASE_URL:-}" ] && [ -n "${DATABASE_PASSWORD_FILE:-}" ]; then
  DATABASE_URL="$(node -e "process.stdout.write('postgresql://linkora:' + encodeURIComponent(require('fs').readFileSync(process.env.DATABASE_PASSWORD_FILE, 'utf8').trim()) + '@db:5432/linkora')")"
  export DATABASE_URL
fi
node node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma
exec node dist/main.js
