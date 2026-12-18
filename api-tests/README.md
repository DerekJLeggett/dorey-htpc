# API tests (REST Assured)

Contract and security checks for the two HTTP layers the project ships:

- `GatewayApiTest` drives the live LAN gateway (`:8780`): IPC dispatch,
  POST-only commands, host-only refusals, asset scope, cross-origin refusal
  and the proxy guard. It is skipped when no gateway answers.
- `StaticAppApiTest` drives the built PWA served by `frontend/e2e/serve-dist.mjs`:
  SPA deep links, security headers, 404 for missing assets, write-method
  refusal, path traversal and malformed encoding. It is skipped when no
  `static.base` is given.

Requires Java 17+ and Maven.

```bash
# Live gateway (start the app first)
mvn -f api-tests/pom.xml test -Dapi.base=http://127.0.0.1:8780

# Built PWA
cd frontend && npm run build
node e2e/serve-dist.mjs &
mvn -f api-tests/pom.xml test -Dstatic.base=http://127.0.0.1:4200

# Both at once
mvn -f api-tests/pom.xml test \
  -Dapi.base=http://127.0.0.1:8780 \
  -Dstatic.base=http://127.0.0.1:4200
```

`./scripts/ci-local.sh` runs both automatically when Maven and an app are
present; use `SKIP_API=1` to skip.
