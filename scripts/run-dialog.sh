#!/usr/bin/env bash
set -euo pipefail

# Allow calling directory from anywhere in repo
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "${SCRIPT_DIR}")"

cd "$PROJECT_ROOT"

SKILL_ID="${ALEXA_SKILL_ID:?Set ALEXA_SKILL_ID to the skill under test}"
LOCALE="${ALEXA_LOCALE:-en-US}"
UTTERANCE=${*:-"chat about my project"}
LOG_FILE="${CODELEXA_PROXY_LOG:-}"

if ! command -v ask >/dev/null 2>&1; then
  printf "[codelexa] ASK CLI is required. Install it with: npm install --global ask-cli\n" >&2
  exit 1
fi

if [[ -n "$LOG_FILE" && -f "$LOG_FILE" ]]; then
  START_LINES=$(wc -l < "$LOG_FILE")
else
  START_LINES=0
fi

printf "[codelexa] Running Alexa dialog: %s\n" "$UTTERANCE"

ask dialog -l "$LOCALE" -s "$SKILL_ID" <<EOF
launch codex
$UTTERANCE
.quit
EOF

if [[ -n "$LOG_FILE" && -f "$LOG_FILE" ]]; then
  END_LINES=$(wc -l < "$LOG_FILE")
else
  END_LINES=0
fi

if [[ "$END_LINES" -gt "$START_LINES" ]]; then
  NEW_LINES=$(sed -n "$((START_LINES + 1)),${END_LINES}p" "$LOG_FILE")
  MATCHING=$(printf '%s\n' "$NEW_LINES" | grep "/alexa" || true)
  if [ -n "$MATCHING" ]; then
    printf "[codelexa] New /alexa hits detected:\n%s\n" "$MATCHING"
  else
    printf "[codelexa] No /alexa requests in new nginx entries (%s new lines).\n" "$((END_LINES - START_LINES))"
  fi
else
  printf "[codelexa] No new nginx /alexa entries detected.\n"
fi
