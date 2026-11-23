#!/bin/sh
# Build the .xpi from this directory: see build.mjs (Node, no dependencies).
exec node "$(dirname "$0")/build.mjs" "$@"
