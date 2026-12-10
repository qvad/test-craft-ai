#!/bin/bash
set -e

# Java Runner Script for TestCraft AI
# Accepts code via stdin or file, compiles and executes it

CODE_FILE="${CODE_DIR}/Main.java"
OUTPUT_FILE="${OUTPUT_DIR}/result.json"

# Read code from stdin if no file provided
if [ ! -f "$CODE_FILE" ]; then
    echo "Reading code from stdin..."
    mkdir -p "$CODE_DIR"
    cat > "$CODE_FILE"
fi

# Extract class name from the code
CLASS_NAME=$(grep -oP 'public\s+class\s+\K\w+' "$CODE_FILE" | head -1)
if [ -z "$CLASS_NAME" ]; then
    CLASS_NAME="Main"
fi

# Rename file to match class name
if [ "$CLASS_NAME" != "Main" ]; then
    mv "$CODE_FILE" "${CODE_DIR}/${CLASS_NAME}.java"
    CODE_FILE="${CODE_DIR}/${CLASS_NAME}.java"
fi

echo "Compiling ${CLASS_NAME}.java..."

# Compile the code
CLASSPATH="/app/libs/*:."
cd "$CODE_DIR"

if javac -cp "$CLASSPATH" -d . "$CODE_FILE" 2>&1; then
    echo "Compilation successful"

    # Execute the code
    echo "Executing ${CLASS_NAME}..."
    START_TIME=$(($(date +%s) * 1000))

    # Run with timeout and capture output
    OUTPUT=$(timeout ${TIMEOUT:-60} java $JAVA_OPTS -cp "$CLASSPATH:." "$CLASS_NAME" 2>&1) || EXIT_CODE=$?

    END_TIME=$(($(date +%s) * 1000))
    DURATION=$(( END_TIME - START_TIME ))

    # Write result
    mkdir -p "$OUTPUT_DIR"
    cat > "$OUTPUT_FILE" << EOF
{
    "status": "${EXIT_CODE:-0}",
    "language": "java",
    "duration_ms": $DURATION,
    "output": $(echo "$OUTPUT" | jq -Rs .),
    "exit_code": ${EXIT_CODE:-0}
}
EOF

    echo "__TESTCRAFT_RESULT_BEGIN__"
    cat "$OUTPUT_FILE"
    echo "__TESTCRAFT_RESULT_END__"
else
    echo "Compilation failed"
    mkdir -p "$OUTPUT_DIR"
    cat > "$OUTPUT_FILE" << EOF
{
    "status": "error",
    "language": "java",
    "error": "compilation_failed",
    "output": $(echo "$OUTPUT" | jq -Rs .),
    "exit_code": 1
}
EOF
    echo "__TESTCRAFT_RESULT_BEGIN__"
    cat "$OUTPUT_FILE"
    echo "__TESTCRAFT_RESULT_END__"
    exit 1
fi
