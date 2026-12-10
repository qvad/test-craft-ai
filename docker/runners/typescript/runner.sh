#!/bin/bash
set -e

# TypeScript Runner Script for TestCraft AI
CODE_FILE="${CODE_DIR}/main.ts"
OUTPUT_FILE="${OUTPUT_DIR}/result.json"

# Read code from stdin if no file provided
if [ ! -f "$CODE_FILE" ]; then
    echo "Reading code from stdin..."
    mkdir -p "$CODE_DIR"
    cat > "$CODE_FILE"
fi

echo "Executing TypeScript code with tsx..."

cd "$CODE_DIR"
START_TIME=$(($(date +%s) * 1000))

# Run TypeScript directly with tsx (faster than tsc + node)
OUTPUT=$(timeout ${TIMEOUT:-60} npx tsx "$CODE_FILE" 2>&1) || EXIT_CODE=$?

END_TIME=$(($(date +%s) * 1000))
DURATION=$(( END_TIME - START_TIME ))

# Write result
mkdir -p "$OUTPUT_DIR"
cat > "$OUTPUT_FILE" << EOF
{
    "status": "${EXIT_CODE:-0}",
    "language": "typescript",
    "duration_ms": $DURATION,
    "output": $(echo "$OUTPUT" | jq -Rs .),
    "exit_code": ${EXIT_CODE:-0}
}
EOF

echo "__TESTCRAFT_RESULT_BEGIN__"
cat "$OUTPUT_FILE"
echo "__TESTCRAFT_RESULT_END__"

if [ "${EXIT_CODE:-0}" != "0" ]; then
    exit 1
fi
