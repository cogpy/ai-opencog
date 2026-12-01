# Workflows

| Workflow | Runs on | What it does |
|---|---|---|
| `ci.yml` | every push to `main`/`develop`, every pull request | Installs the real Theia packages from the lockfile, compiles `common`, `node` and `browser`, then runs the two tests below. Any compiler error fails the run. |
| `build-and-release.yml` | pushes, tags `v*`, manual dispatch | The same install, build and tests, then packs the package, builds the Docker image and (on request) publishes. |
| `github_workflows_unzip-files.yml` | pushes of archives | Unpacks committed archives. |

## What the build checks

```bash
cd ai-opencog
npm ci --ignore-scripts   # real @theia/* 1.64.1 typings; native postinstalls are not needed
npm run build             # tsc -p tsconfig.build.lenient.json, errors are fatal
npm test                  # builds, then runs both tests
```

- `tests/frontend-bindings.test.js` reads the frontend module's sources and fails when a bound
  class injects an identifier the module does not bind, or when one of Theia's identifiers
  (`Agent`, `WidgetFactory`, `CommandContribution`, ...) is rebuilt with `Symbol.for()`. Theia's
  identifiers are unique symbols; a look-alike key is a binding the framework never reads.
- `tests/backend-container.test.js` loads the built backend module into an inversify container,
  resolves every service it binds and round-trips an atom through the AtomSpace.

## Why there is no "auto-fix" workflow any more

Until this change the package was compiled against hand-written stub typings
(`create-stubs.js`) rather than Theia, with `src/browser` excluded from every tsconfig and
compiler errors turned into warnings. Two scheduled workflows "fixed" type errors by appending
more stubs. The result was a frontend written against an API that does not exist: 137 type
errors against the real packages, and a module whose bindings Theia could not see. The stubs
and both workflows are removed; the compiler and the real typings are the check now.

## Not covered yet

- The `*.spec.ts` files are excluded from the build: no test runner (mocha/chai types) is set
  up for them.
- The frontend module is audited statically but never loaded in a browser by CI.
- `npm run lint` runs but is not a gate (about 1,100 findings, mostly `no-explicit-any`).
