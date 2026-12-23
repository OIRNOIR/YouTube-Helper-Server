#!/usr/bin/env bash

cat << EOF > ../pnpm-workspace.yml
allowBuilds:
    "@prisma/engines": true
    esbuild: true
    prisma: true
minimumReleaseAge: 8400
EOF
