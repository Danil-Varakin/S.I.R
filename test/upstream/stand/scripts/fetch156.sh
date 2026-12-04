#!/bin/sh
p="$1"; mkdir -p "$(dirname "$p")"
curl -sf -o "$p" "https://raw.githubusercontent.com/chromium/chromium/156.0.8078.48/$p" || echo "MISS $p"
