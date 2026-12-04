#!/bin/sh
p="$1"; mkdir -p "$(dirname "$p")"
curl -sf -o "$p" "https://raw.githubusercontent.com/chromium/chromium/150.0.7871.186/$p" || echo "MISS $p"
