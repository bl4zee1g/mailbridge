#!/usr/bin/env sh
# Pull the latest server code. The server has no runtime dependencies, so a pull
# is the whole update; restart your process to pick up code changes.
set -eu

cd "$(dirname "$0")"
git pull --ff-only
echo "updated to $(git rev-parse --short HEAD)"
