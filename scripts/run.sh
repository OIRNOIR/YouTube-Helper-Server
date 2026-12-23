#!/usr/bin/env bash

set -e
npm run build
exec node --enable-source-maps dist/index.js
