#!/bin/bash
set -e

# C# Runner Script for TestCraft AI
CODE_FILE="${CODE_DIR}/Program.cs"
OUTPUT_FILE="${OUTPUT_DIR}/result.json"

# Read code from stdin if no file provided
if [ ! -f "$CODE_FILE" ]; then
    echo "Reading code from stdin..."
    mkdir -p "$CODE_DIR"
    cat > "$CODE_FILE"
fi

echo "Building C# project..."

# Create project directory
PROJECT_DIR="${CODE_DIR}/project"
mkdir -p "$PROJECT_DIR"
cp /app/template/template.csproj "$PROJECT_DIR/project.csproj"
cp "$CODE_FILE" "$PROJECT_DIR/Program.cs"

cd "$PROJECT_DIR"

# Build and run
START_TIME=$(($(date +%s) * 1000))

if dotnet build -c Release -o ./bin --nologo -v q 2>&1; then
    echo "Build successful, executing..."
    OUTPUT=$(timeout ${TIMEOUT:-60} dotnet ./bin/project.dll 2>&1) || EXIT_CODE=$?
else
    OUTPUT="Build failed"
    EXIT_CODE=1
fi

END_TIME=$(($(date +%s) * 1000))
DURATION=$(( END_TIME - START_TIME ))

# Write result
mkdir -p "$OUTPUT_DIR"
cat > "$OUTPUT_FILE" << EOF
{
    "status": "${EXIT_CODE:-0}",
    "language": "csharp",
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
