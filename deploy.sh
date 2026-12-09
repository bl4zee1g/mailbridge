#!/usr/bin/env sh
# Pull the latest server code and restart the unit that supervises it.
# The server has no runtime dependencies, so a pull is the whole update.
#
#   ./deploy.sh              # restarts web.service
#   WEB_UNIT=mailbridge.service ./deploy.sh
set -eu

cd "$(dirname "$0")"
git pull --ff-only
systemctl --user restart "${WEB_UNIT:-web.service}"
echo "updated to $(git rev-parse --short HEAD)"
