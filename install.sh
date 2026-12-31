#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE="$SCRIPT_DIR"
if [ ! -f "$SOURCE/init.js" ] && [ -f "$SCRIPT_DIR/free-messages/init.js" ]; then
    SOURCE="$SCRIPT_DIR/free-messages"
fi

if [ ! -f "$SOURCE/init.js" ] || [ ! -f "$SOURCE/plugin.toml" ]; then
    echo "Error: init.js and plugin.toml not found next to this script." >&2
    exit 1
fi

if [ -n "${OPENCODE_CONFIG_DIR:-}" ]; then
    PLUGINS_ROOT="$OPENCODE_CONFIG_DIR/plugins"
else
    PLUGINS_ROOT="$HOME/.config/opencode/plugins"
fi

TARGET="$PLUGINS_ROOT/free-messages"
mkdir -p "$TARGET"
cp "$SOURCE/init.js" "$TARGET/init.js"
cp "$SOURCE/plugin.toml" "$TARGET/plugin.toml"

echo "Installed Free quota gauge (free-messages) to:"
echo "  $TARGET"
echo ""
echo "Next steps:"
echo "  1. Restart OpenCode Desktop (or reload the plugin under Settings -> Extensions -> Plugins)."
echo "  2. Enable/approve 'Free quota gauge' if OpenCode asks."
echo "  3. Open a session: the ring and counter appear in the composer toolbar."
