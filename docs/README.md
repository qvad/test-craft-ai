# TestCraft Documentation

This folder documents the TestCraft test plan editor and runner.

## Quick Links

| Document | Description |
|----------|-------------|
| [Architecture](./ARCHITECTURE.md) | System architecture, components, and design |
| [Features](./FEATURES.md) | Detailed feature documentation |
| [HOCON Reference](./HOCON-REFERENCE.md) | Complete HOCON test plan syntax reference |
| [CLI Reference](./CLI-REFERENCE.md) | Command-line tool usage |
| [API Reference](./API-REFERENCE.md) | REST API endpoint documentation |
| [MCP Server](./MCP.md) | MCP server for AI agents |
| [AI Agent Spec](./AI-AGENT-SPEC.md) | Reference for AI coding agents working on this codebase |
| [Development Guide](./DEVELOPMENT.md) | Guide for contributors and developers |
| [Runbooks](./runbooks/RUNBOOKS.md) | Operational procedures |

## Overview

TestCraft edits and runs JMeter-style test plans. It supports:

- **HOCON test plans**: Human-readable, version-control friendly test definitions, stored in YugabyteDB
- **59 runnable node types**: samplers, controllers, timers, assertions, extractors, config elements and containers
- **JMeter import**: `.jmx` files convert to HOCON plans
- **Multi-language code execution**: Run code snippets in 10 languages in Kubernetes runner pods
- **Optional AI**: an AI chat proxy fills node fields in the web UI
- **Reporting**: JUnit XML, HTML, JSON, Markdown, CSV formats
- **CI/CD integration**: `testcraft run --ci` sets the exit code; Jenkins templates are in `jenkins/`
- **Secure context management**: Encrypted variables and database connections

## Getting Started

### 1. Build the CLI

The CLI is built from `apps/cli`:

```bash
npm install
npm run build --workspace=apps/cli
cd apps/cli && npm link
```

### 2. Create a Test Plan

```bash
testcraft init --template http --output my-tests.hocon
```

Templates: `http`, `database`, `load`. Each one runs as written against a local API.

### 3. Run Tests

```bash
testcraft run my-tests.hocon --api-url http://localhost:3000
```

### 4. View Reports

Reports are generated in `./reports/` (change it with `-o`). The default formats are JSON and JUnit:
- `test-report.json` - JSON format
- `test-report.xml` - JUnit XML format
- `test-report.html` - HTML report (with `-f html`)

## Documentation Structure

```
docs/
├── README.md           # This file
├── ARCHITECTURE.md     # System architecture and design
├── FEATURES.md         # Feature documentation
├── HOCON-REFERENCE.md  # HOCON syntax reference
├── CLI-REFERENCE.md    # CLI tool reference
├── API-REFERENCE.md    # REST API reference
├── MCP.md              # MCP server
├── AI-AGENT-SPEC.md    # Reference for AI coding agents
├── DEVELOPMENT.md      # Development guide
├── runbooks/
│   └── RUNBOOKS.md     # Operational runbooks
└── screenshots/        # UI screenshots
```

## When to Update Documentation

| Making changes to... | Update these docs |
|---------------------|-------------------|
| System architecture | `ARCHITECTURE.md` |
| Adding new features | `FEATURES.md` |
| New node types | `HOCON-REFERENCE.md` |
| CLI commands | `CLI-REFERENCE.md` |
| API endpoints | `API-REFERENCE.md` |
| Build/dev process | `DEVELOPMENT.md` |

## Key Concepts

### Test Plans

Test plans are defined in HOCON format. See [HOCON Reference](./HOCON-REFERENCE.md) for complete syntax.

```hocon
testcraft {
  plan {
    name = "API Tests"
    nodes = [
      {
        id = "health-check"
        type = "http-request"
        name = "Health Check"
        config {
          method = "GET"
          url = "https://api.example.com/health"
        }
      }
    ]
  }
}
```

### Context Management

The context system manages variables, database connections, and state across test steps. See [Features](./FEATURES.md#context-management).

### Reporting

TestCraft generates reports in multiple formats. JUnit XML is used for CI/CD integration. See [Features](./FEATURES.md#reporting-system).

### AI Features

With an AI provider configured, the web UI can fill node fields through the AI chat proxy. AI node types (such as `ai-data-generator`) are defined in `packages/shared-types` but do not run. See [Features](./FEATURES.md#ai-features).

## Support

- Create an issue on GitHub
- Check the [Development Guide](./DEVELOPMENT.md) for contribution guidelines
