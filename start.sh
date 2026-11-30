#!/usr/bin/env bash
# Start the HMS web server, ZeroMQ proxy, and ADC operator window.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/hms"
export HMS_SIMULATOR_CATALOG_DIR="$(cd ../adc/src/adc && pwd)"

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Node.js and npm are required to run the HMS." >&2
  exit 1
fi

if [[ ! -x node_modules/.bin/concurrently ]]; then
  echo "Install HMS dependencies first: npm --prefix hms ci (from the repository root)." >&2
  exit 1
fi

if [[ -z "${ADC_PYTHON:-}" && -x ../adc/.venv/bin/python ]]; then
  ADC_PYTHON=../adc/.venv/bin/python
fi
export ADC_PYTHON="${ADC_PYTHON:-python3}"
export ADC_ZMQ_SERVER_KEY="${ADC_ZMQ_SERVER_KEY:-$(node -p "require('./zmq/curve-keys.json').serverPublicKey")}"
if ! "$ADC_PYTHON" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; then
  echo "Python 3.11+ is required. Set ADC_PYTHON to your Python executable if needed." >&2
  exit 1
fi
if ! "$ADC_PYTHON" -c 'import tkinter' 2>/dev/null; then
  echo "Tkinter is required for the ADC window. Install it for $ADC_PYTHON." >&2
  exit 1
fi

echo "Starting HMS at http://localhost:3000 and the ADC window. Press Ctrl+C to stop all three processes."
exec node_modules/.bin/concurrently \
  --kill-others \
  --names proxy,next,adc \
  --prefix-colors cyan,magenta,green \
  "npm:proxy" "npm:dev" '"$ADC_PYTHON" -u ../adc/run_demo.py'
