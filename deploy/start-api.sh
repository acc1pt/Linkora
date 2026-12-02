#!/bin/sh
set -eu
if [ -z "${DATABASE_URL:-}" ] && [ -n "${DATABASE_PASSWORD_FILE:-}" ]; then
  DATABASE_URL="$(node -e "process.stdout.write('postgresql://linkora:' + encodeURIComponent(require('fs').readFileSync(process.env.DATABASE_PASSWORD_FILE, 'utf8').trim()) + '@db:5432/linkora')")"
  export DATABASE_URL
fi
node node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma
exec node dist/main.js
