#!/usr/bin/env bash

cat << EOF > ../pnpm-workspace.yaml
allowBuilds:
    "@prisma/engines": true
    esbuild: true
    prisma: true
minimumReleaseAge: 8400
EOF

cat ../pnpm-workspace.yaml
