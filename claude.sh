#!/bin/bash
DIR="$(cd "$(dirname "$0")" && pwd)"
SETTINGS="$DIR/.claude/settings.local.json"
APP_ID=$(jq -r '.env.APP_ID' "$SETTINGS")
INSTALL_ID=$(jq -r '.env.INSTALL_ID' "$SETTINGS")
KEY_PATH=$(jq -r '.env.KEY_PATH' "$SETTINGS")
GH_TOKEN=$(gh token generate --app-id "$APP_ID" --installation-id "$INSTALL_ID" --key "$DIR/$KEY_PATH" | jq -r '.token')
tmux new-session -s code-agent -c "$DIR" "GH_TOKEN=$GH_TOKEN claude --permission-mode acceptEdits -c"
