#!/bin/sh
# SPDX-License-Identifier: MIT
# Run one spike experiment in a fresh network namespace (loopback only) with an environment built
# from scratch, so neither the parent's ANTHROPIC_* / proxy variables nor any outbound traffic can
# reach the claude child. Usage: ./run.sh 01-init.mjs
set -e
cd "$(dirname "$0")"
mkdir -p /tmp/opendots-spike-claude/runner-home
exec unshare -n sh -c 'ip link set lo up && exec env -i SPIKE_IS_SANDBOX="$SPIKE_IS_SANDBOX" PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp/opendots-spike-claude/runner-home LANG=C.UTF-8 node "$@"' sh "$@"
