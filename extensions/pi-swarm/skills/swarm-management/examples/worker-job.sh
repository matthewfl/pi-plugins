#!/usr/bin/env bash
set -euo pipefail
# Site module/container/credential setup belongs here.
# Install pi-swarm-node in this job's environment; ordinary pi is NOT this runner.
exec pi-swarm-node "$@"
