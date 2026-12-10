/**
 * Starter plans written by `testcraft init`. Each one validates with 0 errors and 0
 * warnings and runs as written against a local TestCraft API. Values come from run
 * properties with defaults, so `testcraft run plan.conf -v name=value` changes them.
 */

// The plan runs on the API server, so the default URL is that server's own health
// endpoint: it works offline and inside the API container.
const http = `# HTTP API Test Plan
# The plan runs on the TestCraft API server. By default it calls that server's own
# health endpoint. Point it at your API:
#   testcraft run test-plan.conf -v baseUrl=https://api.example.com healthPath=/health
testcraft {
  version = "1.0"

  plan {
    name = "My API Test"
    description = "API test plan created with TestCraft CLI"
    tags = ["api", "smoke"]

    variables {
      baseUrl = "\${__P(baseUrl,http://localhost:3000)}"
      healthPath = "\${__P(healthPath,/api/v1/health)}"
    }

    nodes = [
      {
        name = "API Tests"
        type = "thread-group"
        config {
          threads = 1
          loops = 1
        }
        children = [
          {
            name = "Health Check"
            type = "http-request"
            config {
              method = "GET"
              url = "\${baseUrl}\${healthPath}"
            }
            children = [
              {
                name = "Verify Status 200"
                type = "response-assertion"
                config {
                  testField = "response-code"
                  testType = "equals"
                  patterns = ["200"]
                }
              }
            ]
          }
        ]
      }
    ]
  }
}
`;

const database = `# Database Test Plan
# Runs a query on PostgreSQL or YugabyteDB (YSQL). The defaults are the YugabyteDB
# defaults: 127.0.0.1:5433, database, user and password "yugabyte". Change them with
# run properties:
#   testcraft run test-plan.conf -v dbHost=db.example.com dbPort=5432 dbName=testdb dbUser=app dbPassword=secret
testcraft {
  version = "1.0"

  plan {
    name = "Database Test"
    description = "Database integration tests"
    tags = ["database"]

    variables {
      dbHost = "\${__P(dbHost,127.0.0.1)}"
      dbPort = "\${__P(dbPort,5433)}"
      dbName = "\${__P(dbName,yugabyte)}"
      dbUser = "\${__P(dbUser,yugabyte)}"
      dbPassword = "\${__P(dbPassword,yugabyte)}"
    }

    nodes = [
      {
        name = "DB Tests"
        type = "thread-group"
        config { threads = 1, loops = 1 }
        children = [
          {
            name = "Query Test"
            type = "postgresql-request"
            config {
              host = "\${dbHost}"
              port = "\${dbPort}"
              database = "\${dbName}"
              user = "\${dbUser}"
              password = "\${dbPassword}"
              query = "SELECT 1 AS one"
            }
          }
        ]
      }
    ]
  }
}
`;

const load = `# Load Test Plan
# Several threads repeat one request and check its response time. TestCraft is a
# functional runner: threads start over rampUp seconds, with no throughput shaping.
#   testcraft run test-plan.conf -v baseUrl=https://api.example.com path=/api/products
testcraft {
  version = "1.0"

  plan {
    name = "Load Test"
    description = "Response time under several concurrent threads"
    tags = ["performance", "load"]

    variables {
      baseUrl = "\${__P(baseUrl,http://localhost:3000)}"
      path = "\${__P(path,/api/v1/health)}"
    }

    nodes = [
      {
        name = "Load Test"
        type = "thread-group"
        config {
          threads = 10
          rampUp = 5
          loops = 10
        }
        children = [
          {
            name = "API Request"
            type = "http-request"
            config {
              method = "GET"
              url = "\${baseUrl}\${path}"
            }
            children = [
              {
                name = "Response Time < 2s"
                type = "duration-assertion"
                config { maxDuration = 2000 }
              }
            ]
          }
        ]
      }
    ]
  }
}
`;

export const TEMPLATES: Record<string, string> = { http, database, load };
