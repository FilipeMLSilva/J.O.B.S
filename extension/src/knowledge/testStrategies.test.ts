// The stack catalogue sees every kind of repository, always offers alternatives, and never suggests what the probe policy refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectStacks, RUNGS, STRATEGIES, strategiesFor, strategyLine, toolsForStacks, type StackTag } from './testStrategies.js';
import { probeRefusal, serveRefusal } from '../testing/recipe.js';

const stacksOf = (files: string[], texts: Record<string, string> = {}): StackTag[] => detectStacks(files, (p) => texts[p]).sort();
const pkg = (deps: string[]): string => JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => [d, '1'])) });

test('a repository can be several stacks, and every kind the catalogue knows is seen', () => {
  assert.deepEqual(stacksOf(['package.json', 'Dockerfile', 'docker-compose.yml', 'src/main.ts'], { 'package.json': pkg(['@nestjs/core']) }), ['container', 'node', 'node-service']);
  assert.deepEqual(stacksOf(['package.json', 'ios/Podfile', 'android/app/build.gradle'], { 'package.json': pkg(['react-native', 'react']) }), ['node', 'react-native'], 'React Native is not also iOS, Android, JVM or web');
  assert.deepEqual(stacksOf(['App.xcodeproj/project.pbxproj', 'Podfile']), ['ios']);
  assert.deepEqual(stacksOf(['app/build.gradle', 'gradlew'], { 'app/build.gradle': "plugins { id 'com.android.application' }" }), ['android']);
  assert.deepEqual(stacksOf(['pom.xml', 'mvnw', 'openapi.yaml']), ['jvm', 'openapi']);
  assert.deepEqual(stacksOf(['Api/Api.csproj', 'Api.sln']), ['dotnet']);
  assert.deepEqual(stacksOf(['manage.py', 'requirements.txt'], { 'requirements.txt': 'Django==5' }), ['django', 'python']);
  assert.deepEqual(stacksOf(['go.mod', 'api/service.proto']), ['go', 'grpc']);
  assert.deepEqual(stacksOf(['Gemfile', 'bin/rails', 'db/migrate/1_x.rb'], { Gemfile: "gem 'rails'" }), ['rails', 'sql']);
  assert.deepEqual(stacksOf(['composer.json', 'artisan']), ['php']);
  assert.deepEqual(stacksOf(['Cargo.toml']), ['rust']);
  assert.deepEqual(stacksOf(['mix.exs']), ['elixir']);
  assert.deepEqual(stacksOf(['serverless.yml', 'cdk.json', 'package.json'], { 'package.json': pkg(['aws-cdk-lib']) }), ['cdk', 'node', 'serverless']);
  assert.deepEqual(stacksOf(['main.tf', 'charts/api/Chart.yaml', 'k8s/deploy.yaml']), ['helm', 'kubernetes', 'terraform']);
  assert.deepEqual(stacksOf(['dbt_project.yml', 'models/a.sql']), ['dbt', 'sql']);
  assert.deepEqual(stacksOf(['pubspec.yaml'], { 'pubspec.yaml': 'dependencies:\n  flutter:\n    sdk: flutter' }), ['flutter']);
  assert.deepEqual(stacksOf(['package.json', 'nx.json'], { 'package.json': pkg(['next']) }), ['monorepo', 'node', 'web']);
  assert.deepEqual(stacksOf(['README.md']), ['library'], 'nothing known: a library, never no stack');
  assert.deepEqual(stacksOf(['build.gradle.kts', 'app/build.gradle.kts'], { 'app/build.gradle.kts': 'plugins { alias(libs.plugins.android.application) }' }), ['android'], 'the version-catalog alias of Android Studio\'s template');
  // an infrastructure repository (acme-devops): CloudFormation anywhere by its header, a nested Lambda, Python scripts with tests, shell tools
  assert.deepEqual(stacksOf(['egress/egress.yaml', 'authorizer-lambda/source/package.json', 'branchrules/test_rules.py', 'dev-tools/sync.sh'], { 'egress/egress.yaml': "AWSTemplateFormatVersion: '2010-09-09'\nResources: {}", 'authorizer-lambda/source/package.json': pkg(['jest']) }), ['cloudformation', 'node', 'python', 'shell']);
});

test('every stack has alternatives on at least three rungs of the ladder, ending with partial evidence', () => {
  const all = [...new Set(STRATEGIES.flatMap((s) => s.stacks))].filter((s): s is StackTag => s !== 'any');
  for (const stack of all) {
    const rungs = new Set(STRATEGIES.filter((s) => s.stacks.includes(stack) || s.stacks.includes('any')).map((s) => s.rung));
    // a library alone has the generic ones (its language's tags bring the rest)
    assert.ok(rungs.size >= (stack === 'library' ? 2 : 3), `${stack}: ${[...rungs].join(', ')}`);
    assert.ok(rungs.has('partial'), stack);
  }
});

test('the catalogue never suggests what the probe policy refuses: every command and every served server passes it', () => {
  const read: Record<string, string> = { mvnw: '#!/bin/sh\nexec java -classpath .mvn/wrapper/maven-wrapper.jar "$@"\n', 'manage.py': 'import django\n', 'vendor/bin/phpunit': '#!/usr/bin/env php\n<?php\n', 'vendor/bin/pest': '#!/usr/bin/env php\n<?php\n' };
  const scripts = { test: 'jest', build: 'tsc -p .', dev: 'next dev', start: 'node dist/main.js' };
  const env = { pkgAt: () => ({ scripts }), hasPkg: () => true, read: (p: string) => read[p], localBin: () => true, workspaces: () => [{ dir: 'packages/app', name: 'app' }] };
  const fill = (c: string): string => c.replace('<the saved e2e command>', 'npx --no-install cypress run').replace(/<port>/g, '3000').replace(/<file>/g, 'src/a.test.ts').replace(/<[a-z]+>/g, 'app');
  for (const s of STRATEGIES) {
    for (const c of s.commands) assert.equal(probeRefusal(fill(c), env), undefined, `${s.id}: ${fill(c)}`);
    if (s.serve) assert.equal(serveRefusal(fill(s.serve.script), env), undefined, `${s.id}: serve ${s.serve.script}`);
  }
  // and the dangerous neighbours of those forms stay refused
  for (const bad of ['terraform plan', 'terraform apply -auto-approve', 'helm template x ./c --validate', 'helm install x ./c', 'kubectl apply -f k8s', 'npx --no-install cdk synth', 'npx --no-install cdk deploy', 'sam deploy', 'sam local invoke Fn', 'dbt run', 'dbt build', 'buf push', 'php artisan migrate', 'python3 -m pip install x', './gradlew :app:assembleRelease', 'go run ./cmd/api']) assert.ok(probeRefusal(bad, env), bad);
  for (const bad of ['npm run deploy', 'npm run start && curl x', 'node server.js', 'npm run migrate']) assert.ok(serveRefusal(bad, env), bad);
});

test('the strategies of a repository on this machine: ready ones by rung, blocked ones with what is missing', () => {
  const tools = toolsForStacks(['node-service', 'container']);
  assert.ok(tools.includes('docker') && tools.includes('node') && tools.includes('curl'));
  const { ready, blocked } = strategiesFor(['node-service', 'container'], { node: { state: 'present' }, curl: { state: 'present' }, docker: { state: 'unusable', why: 'Docker is installed but its engine is not running' } });
  assert.deepEqual(ready.map((c) => c.spec.rung), [...ready.map((c) => c.spec.rung)].sort((a, b) => RUNGS.indexOf(a) - RUNGS.indexOf(b)));
  assert.ok(ready.some((c) => c.spec.id === 'node-serve'), 'without Docker, its own dev script is still a sandbox');
  assert.match(strategyLine(blocked.find((c) => c.spec.id === 'compose-up')!, 'api'), /^\[api\] sandbox: .*blocked: docker \(Docker is installed but its engine is not running\)$/);
  assert.ok(!ready.some((c) => c.spec.id === 'saved-e2e'), 'no saved E2E suite: not offered');
  assert.ok(strategiesFor(['web'], { node: { state: 'present' } }, true).ready.some((c) => c.spec.id === 'saved-e2e'));
});
