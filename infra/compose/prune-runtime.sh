#!/bin/sh
# The service image uses Debian glibc and a PostgreSQL Prisma schema.
set -eu
store=node_modules/.pnpm
find "$store" \( -name '@img+sharp-*linuxmusl-*@*' -o -name 'sharp-*linuxmusl-*' \
    -o -name '@rolldown+binding-linux-*-musl@*' -o -name 'binding-linux-*-musl' \
    -o -name 'lightningcss-linux-*-musl@*' -o -name 'lightningcss-linux-*-musl' \) \
    -prune -exec rm -rf -- {} +
for dir in "$store"/@prisma+client@*/node_modules/@prisma/client/runtime \
           "$store"/prisma@*/node_modules/prisma/build; do
    for db in cockroachdb mysql sqlite sqlserver; do
        rm -f -- "$dir"/query_compiler_*_bg."$db".wasm \
                 "$dir"/query_compiler_*_bg."$db".wasm-base64.js \
                 "$dir"/query_compiler_*_bg."$db".wasm-base64.mjs
    done
done

# The compiled web assets include the shipped brand artwork. The editable macOS
# icon and repository test suites are only used by development builds.
rm -rf packages/ui-tokens/assets/Rakazo.icon
find apps/api/src apps/worker/src apps/web/src packages infra/sandboxes/supervisor/src \
    -name node_modules -prune -o -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) -exec rm -f -- {} +
