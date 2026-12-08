#!/usr/bin/env bash
# Model-check the formal models with TLC. Usage: formal/check.sh [config ...]
# With no argument it checks EventDelivery.cfg, EventDelivery-versions.cfg, Rebuild.cfg and
# ConsumerEffects.cfg. A config
# belongs to the module its name starts with: EventDelivery-versions.cfg, the two-version window, is
# checked against EventDelivery.tla.
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=jar.sh
. ./jar.sh
if [ "$#" -eq 0 ]; then
  set -- EventDelivery.cfg EventDelivery-versions.cfg Rebuild.cfg ConsumerEffects.cfg
fi
for config in "$@"; do
  module=${config%%[-.]*}
  echo "== $module ($config)"
  java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -deadlock -cleanup \
    -metadir "${TMPDIR:-/tmp}/formal-states" -config "$config" "$module.tla"
done
