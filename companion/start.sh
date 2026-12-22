#!/bin/sh
# Starts the Transcriber companion. The first start installs it; see README.md.
for python in python3 python3.15 python3.14 python3.13 python3.12 python3.11; do
  if "$python" -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then
    exec "$python" "$(dirname "$0")/start.py" "$@"
  fi
done
echo "The companion needs Python 3.11 or newer: https://www.python.org/downloads/" >&2
exit 1
