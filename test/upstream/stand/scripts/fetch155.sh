#!/bin/sh
p="$1"; mkdir -p "$(dirname "$p")"
curl -sf -o "$p" "https://raw.githubusercontent.com/chromium/chromium/155.0.8059.85/$p" || echo "MISS $p"
