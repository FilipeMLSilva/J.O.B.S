//
// J.O.B.S's one catalogue of how a change is verified locally, per stack, most conclusive first. From a survey of each ecosystem's own docs (the Testing
// agent's research, 2026-12: Jest/Vitest/Playwright CLIs, NestJS, Fastify, Next.js, Angular, React Native, Expo, Detox, Xcode, Android, Flutter, Spring
// Boot, Surefire, Gradle, .NET selective tests, pytest, Django, FastAPI, Flask, Go, Rails, RSpec, Laravel, Symfony, PHPStan, Cargo, Phoenix, Ecto, SAM,
// Serverless, CDK, cfn-lint, Terraform validate/plan, Helm lint/template, kubeconform, dbt, sqlfluff, Alembic, Redocly, Spectral, buf, grpcurl, Pact, Nx,
// Turborepo, Lerna, pnpm filtering, Testcontainers). Every command here passes the Testing agent's probe policy (testing/recipe.ts `probeRefusal`; a test
// holds it): nothing deploys, reaches a cloud or cluster, migrates a real database or writes outside the checkout. Pure; no `vscode` import.

export type StackTag =
  | 'node-service' | 'web' | 'react-native' | 'ios' | 'android' | 'flutter' | 'jvm' | 'dotnet' | 'python' | 'django' | 'go' | 'rails' | 'php' | 'rust' | 'elixir'
  | 'serverless' | 'cdk' | 'terraform' | 'helm' | 'kubernetes' | 'cloudformation' | 'dbt' | 'sql' | 'openapi' | 'graphql' | 'grpc' | 'monorepo' | 'container' | 'library'
  | 'node' | 'shell';

/** The adapt ladder: tried in this order, one rung per attempt. */
export type Rung = 'targeted' | 'suite' | 'static' | 'sandbox' | 'render' | 'partial';
export const RUNGS: readonly Rung[] = ['targeted', 'suite', 'static', 'sandbox', 'render', 'partial'];

export interface StrategySpec {
  id: string;
  stacks: readonly (StackTag | 'any')[];
  rung: Rung;
  title: string;
  /** Probe names (testing/probe.ts PROBES) that must be present; a missing one blocks the strategy. */
  tools: readonly string[];
  /** Command forms, `<...>` to fill in; one program each. */
  commands: readonly string[];
  /** A server it starts in the background (the agent's `serve`), with its usual port. */
  serve?: { script: string; port: number };
  proves: string;
  caveat?: string;
}

const JS_TEST = ['npx --no-install jest --runTestsByPath <file>', 'npx --no-install vitest run <file>', 'npm test'];

export const STRATEGIES: readonly StrategySpec[] = [
  // --- any stack
  { id: 'parse-changed', stacks: ['any'], rung: 'static', title: 'The changed JSON files parse', tools: ['python3'], commands: ['python3 -m json.tool <file>'], proves: 'the data is well formed', caveat: 'not that its content is right' },
  { id: 'saved-e2e', stacks: ['any'], rung: 'suite', title: 'The E2E suite Setup saved, on the changed flow', tools: [], commands: ['<the saved e2e command>'], proves: 'the real flow end to end', caveat: 'a device or browser it needs must work here' },
  { id: 'compose-up', stacks: ['container'], rung: 'sandbox', title: "The repository's own compose stack, then read-only calls", tools: ['docker'], commands: ['docker compose config -q', 'docker compose up -d', 'curl -s http://localhost:<port>/<path>', 'docker compose logs --tail 200'], proves: 'the service answers as the criterion says', caveat: 'its config must point at local services only' },
  { id: 'docker-run', stacks: ['container'], rung: 'sandbox', title: 'A jobs-* container built from its Dockerfile, then read-only calls', tools: ['docker'], commands: ['docker build -t jobs-<name> .', 'docker run -d --rm -p <port>:<port> --name jobs-<name> jobs-<name>', 'curl -s http://localhost:<port>/<path>', 'docker logs --tail 200 jobs-<name>'], proves: 'the built image runs and answers', caveat: 'an image that needs env files or secrets will not start' },
  // --- Node backends
  { id: 'node-targeted', stacks: ['node', 'node-service', 'serverless', 'cdk'], rung: 'targeted', title: 'The targeted unit test of the changed module (supertest / fastify.inject prove routes in-process)', tools: ['node'], commands: JS_TEST, proves: 'the function or route behaviour', caveat: 'mocks can hide integration faults' },
  { id: 'node-static', stacks: ['node', 'node-service', 'web', 'react-native', 'serverless', 'cdk'], rung: 'static', title: 'Typecheck, lint and build', tools: ['node'], commands: ['npx --no-install tsc --noEmit', 'npx --no-install eslint <path>', 'npm run build'], proves: 'it compiles and holds its types' },
  { id: 'node-serve', stacks: ['node-service', 'graphql'], rung: 'sandbox', title: "Its own start/dev script served on a port, then read-only calls", tools: ['node', 'curl'], commands: ['curl -s http://localhost:<port>/<path>'], serve: { script: 'npm run dev', port: 3000 }, proves: 'the HTTP contract of the changed GET route', caveat: 'its config must point at local services; a port in use is a wall' },
  // --- Web
  { id: 'web-component', stacks: ['web'], rung: 'targeted', title: 'The component or unit test of the changed component (jsdom)', tools: ['node'], commands: [...JS_TEST, 'npx --no-install ng test --watch=false --include <spec>'], proves: 'rendering and logic', caveat: 'jsdom is not a real browser' },
  { id: 'web-e2e', stacks: ['web'], rung: 'suite', title: 'Playwright or Cypress on the changed spec', tools: ['node'], commands: ['npx --no-install playwright test <file>', 'npx --no-install cypress run --spec <file>'], proves: 'the real UI flow in a browser', caveat: 'its browsers must be installed; remote APIs make it flaky' },
  { id: 'web-static', stacks: ['web'], rung: 'static', title: 'Framework checks and the production build', tools: ['node'], commands: ['npx --no-install vue-tsc --noEmit', 'npx --no-install svelte-check', 'npx --no-install ng lint', 'npm run build'], proves: 'it bundles, and server rendering compiles' },
  { id: 'web-serve', stacks: ['web'], rung: 'sandbox', title: 'Its dev server on a port, then read the rendered page', tools: ['node', 'curl'], commands: ['curl -s http://localhost:<port>/<path>'], serve: { script: 'npm run dev', port: 3000 }, proves: 'the page server-renders the change' },
  // --- Mobile
  { id: 'rn-jest', stacks: ['react-native'], rung: 'targeted', title: 'The Jest test of the changed screen or hook (react-native-testing-library)', tools: ['node'], commands: JS_TEST, proves: 'JS logic and rendering', caveat: 'native modules are mocked' },
  { id: 'rn-detox', stacks: ['react-native'], rung: 'suite', title: 'Detox on the simulator, when configured', tools: ['detox', 'simulator'], commands: ['npx --no-install detox test -c <config>'], proves: 'the real app flow on a device', caveat: 'needs the build its config names' },
  { id: 'ios-targeted', stacks: ['ios'], rung: 'targeted', title: 'The targeted XCTest on the simulator', tools: ['xcodebuild', 'simulator'], commands: ["xcodebuild test -scheme <scheme> -destination 'platform=iOS Simulator,name=<device>' -only-testing:<target>/<class>/<method> -quiet"], proves: 'unit and UI behaviour', caveat: 'code signing, runtimes and boot time' },
  { id: 'ios-spm', stacks: ['ios'], rung: 'targeted', title: 'Swift package tests on the host', tools: ['swift'], commands: ['swift test --filter <class>'], proves: 'the non-UIKit code', caveat: 'no simulator: UIKit code is not covered' },
  { id: 'ios-build', stacks: ['ios'], rung: 'static', title: 'Build for the simulator', tools: ['xcodebuild'], commands: ["xcodebuild build -scheme <scheme> -destination 'generic/platform=iOS Simulator' -quiet"], proves: 'it compiles' },
  { id: 'android-unit', stacks: ['android'], rung: 'targeted', title: 'The JVM unit test of the changed class (Robolectric included)', tools: ['java'], commands: ["./gradlew :<module>:testDebugUnitTest --tests '<class>'"], proves: 'the logic, with no device' },
  { id: 'android-instrumented', stacks: ['android'], rung: 'suite', title: 'Instrumented tests on a booted emulator', tools: ['java', 'emulator', 'adb'], commands: ['./gradlew :<module>:connectedDebugAndroidTest'], proves: 'behaviour on a device runtime', caveat: 'an emulator must be booted' },
  { id: 'android-build', stacks: ['android'], rung: 'static', title: 'Lint and assemble the debug build', tools: ['java'], commands: ['./gradlew :<module>:lintDebug', './gradlew :<module>:assembleDebug'], proves: 'it compiles and its resources merge' },
  { id: 'flutter-test', stacks: ['flutter'], rung: 'targeted', title: 'The widget or unit test of the changed file', tools: ['flutter'], commands: ['flutter test <file>'], proves: 'logic and widget trees, headless', caveat: 'never update goldens' },
  { id: 'flutter-analyze', stacks: ['flutter'], rung: 'static', title: 'Analyzer', tools: ['flutter'], commands: ['flutter analyze'], proves: 'types and lints' },
  // --- JVM
  { id: 'jvm-targeted', stacks: ['jvm'], rung: 'targeted', title: 'The targeted test or slice test (@WebMvcTest, @DataJpaTest)', tools: ['java'], commands: ['./mvnw -q -Dtest=<class> test', "./gradlew test --tests '<class>'"], proves: 'unit and slice behaviour' },
  { id: 'jvm-integration', stacks: ['jvm'], rung: 'suite', title: 'Integration tests with Testcontainers', tools: ['java', 'docker'], commands: ['./mvnw -q verify', './gradlew integrationTest'], proves: 'real database or queue behaviour in throwaway containers', caveat: 'without Docker it says no valid Docker environment: a wall, not a bug' },
  { id: 'jvm-compile', stacks: ['jvm'], rung: 'static', title: 'Compile', tools: ['java'], commands: ['./mvnw -q -DskipTests compile', './gradlew compileJava'], proves: 'it compiles' },
  { id: 'jvm-serve', stacks: ['jvm'], rung: 'sandbox', title: 'The app run locally, then its health and the changed route', tools: ['java', 'curl'], commands: ['curl -s http://localhost:<port>/actuator/health'], serve: { script: './mvnw spring-boot:run', port: 8080 }, proves: 'the HTTP contract', caveat: 'only with a local or in-memory datasource' },
  // --- .NET
  { id: 'dotnet-targeted', stacks: ['dotnet'], rung: 'targeted', title: 'The filtered test (WebApplicationFactory proves routes in-process)', tools: ['dotnet'], commands: ['dotnet test --filter FullyQualifiedName~<class>'], proves: 'unit and integration behaviour' },
  { id: 'dotnet-build', stacks: ['dotnet'], rung: 'static', title: 'Build with warnings as errors', tools: ['dotnet'], commands: ['dotnet build -warnaserror'], proves: 'it compiles' },
  { id: 'dotnet-serve', stacks: ['dotnet'], rung: 'sandbox', title: 'The app run on a local port, then read-only calls', tools: ['dotnet', 'curl'], commands: ['curl -s http://localhost:<port>/health'], serve: { script: 'dotnet run --project <project> --urls http://localhost:5099', port: 5099 }, proves: 'the HTTP contract', caveat: 'its connection strings must be local' },
  // --- Python
  { id: 'py-targeted', stacks: ['python', 'django'], rung: 'targeted', title: 'The targeted pytest (FastAPI TestClient / Flask test_client prove routes in-process)', tools: ['python3'], commands: ['python3 -m pytest <file> -x -q', 'python3 -m pytest -k <name> -q'], proves: 'unit and route behaviour' },
  { id: 'django-test', stacks: ['django'], rung: 'targeted', title: "Django's test runner and system check", tools: ['python3'], commands: ['python3 manage.py test <app>', 'python3 manage.py check'], proves: 'behaviour and project consistency', caveat: 'it creates a test database on the configured server: confirm it is local' },
  { id: 'py-static', stacks: ['python', 'django'], rung: 'static', title: 'Types and lint', tools: ['python3'], commands: ['python3 -m mypy <path>', 'ruff check <path>'], proves: 'types and lints' },
  { id: 'py-serve', stacks: ['python', 'django'], rung: 'sandbox', title: 'The app served locally, then read-only calls', tools: ['python3', 'curl'], commands: ['curl -s http://localhost:<port>/openapi.json'], serve: { script: 'uvicorn <module>:app --port 8000', port: 8000 }, proves: 'the HTTP contract', caveat: 'only against a local or sqlite database' },
  // --- Go, Rust, Elixir
  { id: 'go-targeted', stacks: ['go'], rung: 'targeted', title: 'The targeted Go test (httptest proves handlers)', tools: ['go'], commands: ['go test -count=1 -run <name> ./...'], proves: 'unit and handler behaviour' },
  { id: 'go-static', stacks: ['go'], rung: 'static', title: 'Build and vet', tools: ['go'], commands: ['go build ./...', 'go vet ./...'], proves: 'it compiles and vets clean' },
  { id: 'go-serve', stacks: ['go'], rung: 'sandbox', title: 'The service run locally, then its health', tools: ['go', 'curl'], commands: ['curl -s http://localhost:<port>/healthz'], serve: { script: 'go run .', port: 8080 }, proves: 'the HTTP contract' },
  { id: 'rust-targeted', stacks: ['rust'], rung: 'targeted', title: 'The targeted Cargo test, doc tests included', tools: ['cargo'], commands: ['cargo test <name>', 'cargo test --doc'], proves: 'unit behaviour' },
  { id: 'rust-check', stacks: ['rust'], rung: 'static', title: 'Check and Clippy', tools: ['cargo'], commands: ['cargo check --all-targets', 'cargo clippy --all-targets'], proves: 'it compiles and lints clean' },
  { id: 'elixir-test', stacks: ['elixir'], rung: 'targeted', title: 'The targeted ExUnit test (ConnCase proves routes in-process)', tools: ['mix'], commands: ['mix test <file>'], proves: 'unit and route behaviour', caveat: 'its test alias may create a database: confirm config/test.exs is local' },
  { id: 'elixir-compile', stacks: ['elixir'], rung: 'static', title: 'Compile with warnings as errors', tools: ['mix'], commands: ['mix compile --warnings-as-errors', 'mix format --check-formatted'], proves: 'it compiles' },
  // --- Ruby, PHP
  { id: 'rails-test', stacks: ['rails'], rung: 'targeted', title: 'The targeted spec or test', tools: ['bundle'], commands: ['bundle exec rspec <file>', 'bundle exec rails test <file>'], proves: 'behaviour', caveat: 'it uses the test database: confirm DATABASE_URL is local' },
  { id: 'rails-static', stacks: ['rails'], rung: 'static', title: 'RuboCop and Brakeman', tools: ['bundle'], commands: ['bundle exec rubocop <file>', 'bundle exec brakeman -q'], proves: 'style and static security' },
  { id: 'rails-serve', stacks: ['rails'], rung: 'sandbox', title: 'The app served locally, then /up', tools: ['bundle', 'curl'], commands: ['curl -s http://localhost:<port>/up'], serve: { script: 'bundle exec rails server -p 3000', port: 3000 }, proves: 'it boots and answers' },
  { id: 'php-test', stacks: ['php'], rung: 'targeted', title: 'The filtered PHPUnit or Pest test', tools: ['php'], commands: ['php artisan test --filter <name>', 'vendor/bin/phpunit --filter <name>', 'vendor/bin/pest <file>'], proves: 'behaviour', caveat: 'RefreshDatabase wipes the configured database: confirm phpunit.xml uses sqlite' },
  { id: 'php-static', stacks: ['php'], rung: 'static', title: 'Lint and PHPStan', tools: ['php'], commands: ['php -l <file>', 'vendor/bin/phpstan analyse <path>', 'php artisan route:list'], proves: 'syntax, types, routes' },
  { id: 'php-serve', stacks: ['php'], rung: 'sandbox', title: 'The app served locally, then read-only calls', tools: ['php', 'curl'], commands: ['curl -s http://localhost:<port>/<path>'], serve: { script: 'php artisan serve --port=8000', port: 8000 }, proves: 'the HTTP contract' },
  // --- Serverless and infrastructure (offline render; never the cloud)
  { id: 'cfn-lint', stacks: ['serverless', 'cloudformation'], rung: 'render', title: 'Template lint, offline', tools: ['cfn-lint'], commands: ['cfn-lint <template>', 'sam validate --lint'], proves: 'the template is valid', caveat: 'syntax and schema, not the real effect' },
  { id: 'cdk-synth', stacks: ['cdk'], rung: 'render', title: 'CDK assertion tests and synth without lookups', tools: ['cdk'], commands: ['npx --no-install jest', 'npx --no-install cdk synth --quiet --no-lookups'], proves: 'the stack renders as intended', caveat: 'fromLookup needs credentials: synth fails without them' },
  { id: 'tf-validate', stacks: ['terraform'], rung: 'render', title: 'Format, init without a backend, validate', tools: ['terraform'], commands: ['terraform fmt -check -recursive', 'terraform init -backend=false -input=false', 'terraform validate'], proves: 'syntax and internal consistency', caveat: 'init downloads providers; never plan against a real backend' },
  { id: 'tf-lint', stacks: ['terraform'], rung: 'static', title: 'TFLint', tools: ['tflint'], commands: ['tflint'], proves: 'provider-aware lint' },
  { id: 'helm-render', stacks: ['helm', 'kubernetes'], rung: 'render', title: 'Chart lint, render and schema-check, no cluster', tools: ['helm'], commands: ['helm lint <chart> --strict', 'helm template <release> <chart>'], proves: 'the manifests render', caveat: 'never --validate or a server dry run' },
  { id: 'k8s-schema', stacks: ['kubernetes', 'helm'], rung: 'render', title: 'Manifest schema validation', tools: ['kubeconform'], commands: ['kubeconform -strict -summary <dir>', 'kubectl kustomize <dir>'], proves: 'the manifests match their schemas' },
  // --- Data and APIs
  { id: 'dbt-parse', stacks: ['dbt'], rung: 'render', title: 'dbt parse and selection', tools: ['dbt'], commands: ['dbt parse', 'dbt ls --select <model>'], proves: 'the project parses and the model is selected', caveat: 'running models needs a local target only' },
  { id: 'sql-lint', stacks: ['sql', 'dbt'], rung: 'static', title: 'SQL lint', tools: ['sqlfluff'], commands: ['sqlfluff lint <file>'], proves: 'the SQL parses and lints' },
  { id: 'openapi-lint', stacks: ['openapi'], rung: 'render', title: 'OpenAPI lint', tools: ['node'], commands: ['npx --no-install redocly lint <spec>', 'npx --no-install spectral lint <spec>'], proves: 'the contract is valid' },
  { id: 'graphql-validate', stacks: ['graphql'], rung: 'render', title: 'Operations validated against the schema', tools: ['node'], commands: ['npx --no-install graphql-inspector validate <documents> <schema>'], proves: 'the operations match the schema' },
  { id: 'grpc', stacks: ['grpc'], rung: 'render', title: 'Proto lint and build; health and list on a served server', tools: ['buf'], commands: ['buf lint', 'buf build', 'grpcurl -plaintext localhost:<port> list'], proves: 'the protos and the served services' },
  // --- Shell
  { id: 'shell-bats', stacks: ['shell'], rung: 'targeted', title: 'The Bats tests of the changed script', tools: ['bats'], commands: ['bats <dir>'], proves: 'the script\'s behaviour' },
  { id: 'shell-check', stacks: ['shell'], rung: 'static', title: 'Syntax check (no execution) and ShellCheck', tools: [], commands: ['bash -n <file>', 'shellcheck <file>'], proves: 'it parses, and the usual shell pitfalls are absent', caveat: 'ShellCheck must be installed for its half' },
  // --- Monorepos
  { id: 'mono-affected', stacks: ['monorepo'], rung: 'targeted', title: 'Only the affected packages', tools: ['node'], commands: ['npx --no-install nx affected -t test --base=origin/main', 'npx --no-install turbo run test --filter=<package>', 'pnpm --filter <package> test'], proves: 'the changed package and its dependents', caveat: 'remote caches are cloud accounts: keep them off' },
  // --- the last rung, everywhere
  { id: 'partial', stacks: ['any'], rung: 'partial', title: 'Partial evidence: the change\'s own unit tests, the build and the logs, named as partial', tools: [], commands: [], proves: 'part of the criterion, said as such' },
];

const has = (files: readonly string[], re: RegExp): boolean => files.some((f) => re.test(f));

function depsOf(text: string | undefined): Set<string> {
  try {
    const j = JSON.parse(text ?? '{}') as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; workspaces?: unknown };
    return new Set([...Object.keys(j.dependencies ?? {}), ...Object.keys(j.devDependencies ?? {}), ...(j.workspaces ? ['<workspaces>'] : [])]);
  } catch {
    return new Set();
  }
}

/** Every stack the repository shows (a repository can be several: a web app with a GraphQL API in a container, an infrastructure repo with a Lambda). */
export function detectStacks(files: readonly string[], read: (path: string) => string | undefined): StackTag[] {
  const out = new Set<StackTag>();
  // the root package.json and the nested ones (a Lambda's source, a tool), at most a few
  const pkgs = files.filter((f) => /(^|\/)package\.json$/.test(f) && !/node_modules\//.test(f)).slice(0, 12);
  const d = new Set(pkgs.flatMap((f) => [...depsOf(read(f))]));
  if (pkgs.length) out.add('node');
  const any = (...xs: string[]): boolean => xs.some((x) => d.has(x));
  const rn = any('react-native', 'expo');
  if (rn) out.add('react-native');
  else if (has(files, /\.xcodeproj\/|(^|\/)Package\.swift$|(^|\/)Podfile$/)) out.add('ios');
  const gradle = files.filter((p) => /(^|\/)build\.gradle(\.kts)?$/.test(p)).map((p) => read(p) ?? '').join('\n');
  // a React Native app's android/ and ios/ folders are its own, not separate apps
  // the plugin id, or its version-catalog alias (Android Studio's template), or a manifest
  if (/com\.android\.(application|library)|libs\.plugins\.android\.(application|library)/.test(gradle) || has(files, /(^|\/)AndroidManifest\.xml$/)) {
    if (!rn) out.add('android');
  }
  else if (gradle || has(files, /(^|\/)pom\.xml$/)) out.add('jvm');
  if (/^\s*flutter\s*:/m.test(read('pubspec.yaml') ?? '')) out.add('flutter');
  if (any('next', 'react', 'vue', '@angular/core', 'svelte', '@sveltejs/kit', 'nuxt', 'astro') && !out.has('react-native')) out.add('web');
  if (any('express', 'fastify', '@nestjs/core', 'koa', '@hapi/hapi', 'hapi', '@apollo/server', 'graphql-yoga')) out.add('node-service');
  if (has(files, /\.(csproj|fsproj|sln|slnx)$/)) out.add('dotnet');
  const py = `${read('pyproject.toml') ?? ''}\n${read('requirements.txt') ?? ''}`;
  if (has(files, /(^|\/)manage\.py$/) || /\bdjango\b/i.test(py)) out.add('django');
  if (py.trim() || has(files, /(^|\/)(setup\.py|pytest\.ini|tox\.ini)$|\.py$/)) out.add('python');
  if (has(files, /(^|\/)go\.mod$/)) out.add('go');
  if (has(files, /(^|\/)Cargo\.toml$/)) out.add('rust');
  if (has(files, /(^|\/)mix\.exs$/)) out.add('elixir');
  if (/['"]rails['"]/.test(read('Gemfile') ?? '') || has(files, /(^|\/)bin\/rails$/)) out.add('rails');
  if (has(files, /(^|\/)composer\.json$/)) out.add('php');
  if (has(files, /(^|\/)(serverless\.(ya?ml|ts|js)|samconfig\.toml)$/) || /AWS::Serverless/.test(read('template.yaml') ?? read('template.yml') ?? '')) out.add('serverless');
  if (has(files, /(^|\/)cdk\.json$/)) out.add('cdk');
  if (has(files, /\.tf$/)) out.add('terraform');
  if (has(files, /(^|\/)Chart\.yaml$/)) out.add('helm');
  if (has(files, /(^|\/)kustomization\.ya?ml$|(^|\/)(k8s|kubernetes|manifests)\//)) out.add('kubernetes');
  // a CloudFormation template anywhere: by its own header, read from the files the scan read
  if (has(files, /(^|\/)(cloudformation|cfn)\/.*\.(ya?ml|json)$|\.cfn\.(ya?ml|json)$/) || files.some((f) => /\.(ya?ml|json|template)$/.test(f) && /AWSTemplateFormatVersion|AWS::Serverless-/.test(read(f) ?? ''))) out.add('cloudformation');
  if (has(files, /\.(sh|bash)$/)) out.add('shell');
  if (has(files, /(^|\/)dbt_project\.yml$/)) out.add('dbt');
  if (has(files, /(^|\/)(migrations|db\/migrate)\/|\.sql$|(^|\/)alembic\.ini$|(^|\/)schema\.prisma$/)) out.add('sql');
  if (has(files, /(^|\/)(openapi|swagger)[\w.-]*\.(ya?ml|json)$/)) out.add('openapi');
  if (has(files, /\.(graphql|gql)$/) || any('graphql')) out.add('graphql');
  if (has(files, /\.proto$|(^|\/)buf\.ya?ml$/)) out.add('grpc');
  if (has(files, /^(nx\.json|turbo\.json|lerna\.json|pnpm-workspace\.yaml)$/) || d.has('<workspaces>')) out.add('monorepo');
  if (has(files, /(^|\/)(Dockerfile|(docker-)?compose\.ya?ml)$/)) out.add('container');
  // nothing that runs as an app, a service or infrastructure: a library (or tools, data, documents)
  const plain = new Set<StackTag>(['node', 'python', 'shell', 'container', 'sql', 'monorepo']);
  if (![...out].some((x) => !plain.has(x))) out.add('library');
  return [...out];
}

/** The probe names the stacks' strategies need. */
export function toolsForStacks(stacks: readonly StackTag[]): string[] {
  return [...new Set(STRATEGIES.filter((s) => s.stacks.some((x) => x === 'any' || stacks.includes(x as StackTag))).flatMap((s) => s.tools))];
}

export interface StrategyChoice {
  spec: StrategySpec;
  /** Tools not present here, with why. */
  missing: string[];
}

/** The strategies of these stacks, in ladder order: the ones every tool of works here, and the ones a missing tool blocks. */
export function strategiesFor(stacks: readonly StackTag[], probe: Readonly<Record<string, { state: string; why?: string }>>, hasSavedE2e = false): { ready: StrategyChoice[]; blocked: StrategyChoice[] } {
  const ready: StrategyChoice[] = [];
  const blocked: StrategyChoice[] = [];
  for (const spec of STRATEGIES) {
    if (spec.id === 'saved-e2e' && !hasSavedE2e) continue;
    if (!spec.stacks.some((x) => x === 'any' || stacks.includes(x as StackTag))) continue;
    const missing = spec.tools.filter((t) => probe[t]?.state !== 'present').map((t) => `${t}${probe[t]?.state === 'unusable' ? ` (${probe[t]?.why ?? 'not usable'})` : probe[t] ? ' (not installed)' : ' (not probed)'}`);
    (missing.length ? blocked : ready).push({ spec, missing });
  }
  const byRung = (a: StrategyChoice, b: StrategyChoice): number => RUNGS.indexOf(a.spec.rung) - RUNGS.indexOf(b.spec.rung);
  return { ready: ready.sort(byRung), blocked: blocked.sort(byRung) };
}

/** One line per strategy, as the Testing agent reads it. */
export function strategyLine(c: StrategyChoice, repo?: string): string {
  const s = c.spec;
  const cmds = s.commands.map((x) => `\`${x}\``).join(', ');
  return `${repo ? `[${repo}] ` : ''}${s.rung}: ${s.title}${cmds ? ` (${cmds})` : ''}${s.serve ? `; serve \`${s.serve.script}\` on ${s.serve.port}` : ''}; proves ${s.proves}${s.caveat ? `; caveat: ${s.caveat}` : ''}${c.missing.length ? `; blocked: ${c.missing.join(', ')}` : ''}`;
}
