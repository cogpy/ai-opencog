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
npm test                  # the two wiring tests, then the spec suite (mocha)
```

- `tests/frontend-bindings.test.js` reads the frontend module's sources and fails when a bound
  class injects an identifier the module does not bind, or when one of Theia's identifiers
  (`Agent`, `WidgetFactory`, `CommandContribution`, ...) is rebuilt with `Symbol.for()`. Theia's
  identifiers are unique symbols; a look-alike key is a binding the framework never reads.
- `tests/backend-container.test.js` loads the built backend module into an inversify container,
  resolves every service it binds and round-trips an atom thr- The tests need Node 20 or later (Theia's CommonJS code requires an ES-module-only package,
  which Node 18 refuses).
- `npm run test:specs` runs every `src/**/*.spec.ts` under Mocha (301 tests). The specs load
  the real Theia browser modules in a simulated DOM (`tests/setup/dom.js`); `src/test/theia-mocks.ts`
  supplies stand-ins for the Theia services, bound under the identifiers the classes inject.

ough the AtomSpace.

## Why there is no "auto-fix" workflow any more

Until this change the package was compiled against hand-written stub typings
(`create-stubs.js`) rather than Theia, with `src/browser` excluded from every tsconfig and
compiler errors turned into warnings. Two scheduled workflows "fixed" type errors by appending
more stubs. The result was a frontend written against an API that does not exist: 137 type
errors against the real packages, and a module whose bindings Theia could not see. The stubs
and both workflows are removed; the compiler and the real typings are the check now.

## Not covered yet

- The frontend is exercised class by class in a simulated DOM, but no Theia application is
  started and no real browser is driven by CI.
- `npm run lint` runs but is not a gate (about 1,100 findings, mostly `no-explicit-any`).
- `tests/validate-resource-requirements.js`, `validate-advanced-learning.js` and
  `validate-production-optimization.js` look for documents and paths that are not in this
  repository. They are not part of CI.
