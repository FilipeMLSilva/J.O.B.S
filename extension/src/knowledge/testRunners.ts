// The unit and integration test runners of every language J.O.B.S knows, from a survey of each ecosystem's own docs, and how
// a repository's root files give each away. Setup (devagent/pipeline/checkTools.ts) proposes the command; one that cannot run as one plain
// command, or could do more than test (Terraform, Foundry), is named and held. JavaScript (Jest, Vitest, Mocha, node:test), Python (pytest),
// Rust and Go keep their own rules in checkTools.ts. Pure; no `vscode` import.

export interface RunnerSpec {
  tool: string;
  language: string;
  /** Any of these files or folders (relative) is there. `*.ext` means a root file with that ending (a folder listing is needed). */
  files: readonly string[];
  /** And, when given, one of these files holds this text. */
  contains?: readonly [file: string, text: RegExp];
  /** The command, run from the repository root; `exec` runs a package binary through the package manager. */
  command?: string;
  exec?: readonly [bin: string, args: string];
  /** Found, named, never saved, and why. */
  held?: string;
  /** Another runner of the same language that wins when both match (Pest over PHPUnit). */
  yieldsTo?: readonly string[];
}

export const UNIT_RUNNERS: readonly RunnerSpec[] = [
  // --- JavaScript and TypeScript, beyond the test script (checkTools.ts)
  { tool: 'Jasmine', language: 'JavaScript', files: ['spec/support/jasmine.json', 'spec/support/jasmine.mjs'], exec: ['jasmine', ''] },
  { tool: 'AVA', language: 'JavaScript', files: ['ava.config.js', 'ava.config.cjs', 'ava.config.mjs'], exec: ['ava', ''] },
  { tool: 'tap', language: 'JavaScript', files: ['.taprc'], exec: ['tap', ''] },
  { tool: 'Karma', language: 'JavaScript', files: ['karma.conf.js', 'karma.conf.cjs', 'karma.conf.ts'], held: 'it starts a browser; add its command in setup if this machine runs it' },
  { tool: 'Deno test', language: 'TypeScript', files: ['deno.json', 'deno.jsonc'], command: 'deno test' },
  { tool: 'Hardhat', language: 'Solidity', files: ['hardhat.config.js', 'hardhat.config.ts', 'hardhat.config.cjs'], exec: ['hardhat', 'test'] },
  // --- Python, beyond pytest
  { tool: 'nose2', language: 'Python', files: ['unittest.cfg', 'nose2.cfg'], command: 'nose2' },
  // --- JVM
  { tool: 'Maven (JUnit, TestNG, Spock)', language: 'Java', files: ['mvnw'], contains: ['mvnw', /./], command: './mvnw -q test' },
  { tool: 'Maven (JUnit, TestNG, Spock)', language: 'Java', files: ['pom.xml'], command: 'mvn -q test', yieldsTo: ['Maven (JUnit, TestNG, Spock)'] },
  { tool: 'Gradle (JUnit, Kotest, Spock)', language: 'Java/Kotlin', files: ['gradlew'], contains: ['gradlew', /./], command: './gradlew test' },
  { tool: 'Gradle (JUnit, Kotest, Spock)', language: 'Java/Kotlin', files: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'], command: 'gradle test', yieldsTo: ['Gradle (JUnit, Kotest, Spock)'] },
  { tool: 'sbt (ScalaTest, MUnit, specs2)', language: 'Scala', files: ['build.sbt'], command: 'sbt test' },
  // --- .NET
  { tool: 'dotnet test (xUnit, NUnit, MSTest)', language: 'C#', files: ['*.sln', '*.slnx', '*.csproj', '*.fsproj', 'Directory.Build.props', 'global.json'], command: 'dotnet test' },
  // --- Ruby, PHP
  { tool: 'RSpec', language: 'Ruby', files: ['.rspec', 'spec/spec_helper.rb'], command: 'bundle exec rspec' },
  { tool: 'RSpec', language: 'Ruby', files: ['Gemfile'], contains: ['Gemfile', /['"]rspec(-rails)?['"]/], command: 'bundle exec rspec', yieldsTo: ['RSpec'] },
  { tool: 'Minitest', language: 'Ruby', files: ['test/test_helper.rb'], command: 'bundle exec rake test', yieldsTo: ['RSpec'] },
  { tool: 'Pest', language: 'PHP', files: ['tests/Pest.php'], command: 'vendor/bin/pest' },
  { tool: 'Pest', language: 'PHP', files: ['composer.json'], contains: ['composer.json', /"pestphp\/pest"/], command: 'vendor/bin/pest', yieldsTo: ['Pest'] },
  { tool: 'PHPUnit', language: 'PHP', files: ['phpunit.xml', 'phpunit.xml.dist', 'phpunit.dist.xml'], command: 'vendor/bin/phpunit', yieldsTo: ['Pest'] },
  { tool: 'PHPUnit', language: 'PHP', files: ['composer.json'], contains: ['composer.json', /"phpunit\/phpunit"/], command: 'vendor/bin/phpunit', yieldsTo: ['Pest', 'PHPUnit'] },
  // --- Apple, Dart and Flutter
  { tool: 'swift test (XCTest, Swift Testing)', language: 'Swift', files: ['Package.swift'], contains: ['Package.swift', /\.testTarget\s*\(/], command: 'swift test' },
  { tool: 'flutter test', language: 'Dart', files: ['pubspec.yaml'], contains: ['pubspec.yaml', /^\s*flutter_test\s*:/m], command: 'flutter test' },
  { tool: 'dart test', language: 'Dart', files: ['pubspec.yaml'], contains: ['pubspec.yaml', /^\s*test\s*:/m], command: 'dart test', yieldsTo: ['flutter test'] },
  // --- BEAM, functional
  { tool: 'ExUnit', language: 'Elixir', files: ['mix.exs'], command: 'mix test' },
  { tool: 'EUnit', language: 'Erlang', files: ['rebar.config'], command: 'rebar3 eunit', yieldsTo: ['ExUnit'] },
  { tool: 'stack test (Hspec, HUnit, tasty)', language: 'Haskell', files: ['stack.yaml'], command: 'stack test' },
  { tool: 'cabal test (Hspec, HUnit, tasty)', language: 'Haskell', files: ['cabal.project', '*.cabal'], command: 'cabal test', yieldsTo: ['stack test (Hspec, HUnit, tasty)'] },
  { tool: 'lein test', language: 'Clojure', files: ['project.clj'], command: 'lein test' },
  { tool: 'clojure.test', language: 'Clojure', files: ['deps.edn'], contains: ['deps.edn', /:test\b/], command: 'clojure -X:test', yieldsTo: ['lein test'] },
  { tool: 'dune test (Alcotest, OUnit)', language: 'OCaml', files: ['dune-project'], command: 'dune test' },
  // --- systems and scripting
  { tool: 'zig build test', language: 'Zig', files: ['build.zig'], command: 'zig build test' },
  { tool: 'nimble test', language: 'Nim', files: ['*.nimble'], command: 'nimble test' },
  { tool: 'CTest (GoogleTest, Catch2, doctest)', language: 'C/C++', files: ['CMakeLists.txt'], contains: ['CMakeLists.txt', /\b(enable_testing|add_test|gtest_discover_tests|catch_discover_tests)\s*\(/], held: 'it needs a CMake build first (cmake -B build, then ctest --test-dir build); add its command in setup' },
  { tool: 'prove (Test::More)', language: 'Perl', files: ['cpanfile', 'Makefile.PL', 'Build.PL'], command: 'prove -lr t' },
  { tool: 'busted', language: 'Lua', files: ['.busted'], command: 'busted' },
  { tool: 'Julia Test', language: 'Julia', files: ['test/runtests.jl'], held: 'Pkg.test() needs a quoted Julia expression; add its command in setup' },
  { tool: 'testthat', language: 'R', files: ['DESCRIPTION'], contains: ['DESCRIPTION', /\btestthat\b/], held: 'it runs through R (devtools::test()); add its command in setup' },
  // --- infrastructure and contracts: these tools can also change real systems
  { tool: 'terraform test', language: 'Terraform', files: ['*.tftest.hcl'], held: 'terraform can also change infrastructure; add `terraform test` in setup if this machine should run it' },
  { tool: 'Foundry (forge test)', language: 'Solidity', files: ['foundry.toml'], held: 'forge can also deploy; add `forge test` in setup if this machine should run it' },
];

/** The programs these commands start, for the check-command policy. */
export const UNIT_RUNNER_PROGRAMS: readonly string[] = ['deno', 'nose2', 'mvnw', 'sbt', 'bundle', 'vendor/bin/pest', 'vendor/bin/phpunit', 'swift', 'flutter', 'dart', 'mix', 'rebar3', 'stack', 'cabal', 'lein', 'clojure', 'dune', 'zig', 'nimble', 'prove', 'busted'];
