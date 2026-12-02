#!/bin/sh
set -eu
# Keep the bundled server's CUDA libraries specific to its own process.
export LD_LIBRARY_PATH="/opt/llama:${LD_LIBRARY_PATH:-}"
exec /opt/llama/llama-server "$@"
