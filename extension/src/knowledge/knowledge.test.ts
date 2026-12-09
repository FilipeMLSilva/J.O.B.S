// J.O.B.S's shared knowledge of languages, documentation systems and test runners, as every extractor reads it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectDocsSystems, docsSystemsLine } from './docsSystems.js';
import { inIgnoredDir, isDocPath, isGeneratedPath, isSourcePath, isTestPath, languageOf } from './languages.js';

test('languages: source, tests and generated code in every ecosystem, by folder or by name', () => {
  for (const [path, lang] of [['app/src/main/kotlin/Offer.kt', 'Kotlin'], ['lib/offer.dart', 'Dart'], ['lib/my_app/offer.ex', 'Elixir'], ['Sources/Offer.swift', 'Swift'], ['src/Offer.scala', 'Scala'], ['contracts/Token.sol', 'Solidity'], ['main.tf', 'Terraform']] as const) {
    assert.equal(languageOf(path)?.name, lang, path);
    assert.ok(isSourcePath(path), path);
  }
  for (const t of ['src/a.test.ts', 'pkg/a_test.go', 'tests/test_a.py', 'src/test/java/a/OfferServiceTest.java', 'app/src/androidTest/a/B.kt', 'spec/models/user_spec.rb', 'MyAppTests/LoginTests.swift', 'test/widget_test.dart', 't/basic.t', 'src/AuditIT.java', 'src/TestUtils.java', 'tests/main.tftest.hcl', 'test/offer.bats']) {
    assert.ok(isTestPath(t), t);
    assert.ok(!isSourcePath(t), t);
  }
  for (const s of ['src/Testimonial.java', 'src/PROFIT.java', 'src/offer.ts', 'lib/user.rb']) assert.ok(!isTestPath(s), s);
  for (const g of ['lib/a.g.dart', 'lib/a.freezed.dart', 'src/types.d.ts', 'api/offer_pb2.py', 'Forms/Main.Designer.cs', 'src/__generated__/a.ts']) assert.ok(isGeneratedPath(g) && !isSourcePath(g), g);
  for (const i of ['node_modules/x/a.js', 'ios/Pods/A/a.m', '.dart_tool/a.dart', 'target/classes/A.java', '_build/dev/lib/a.ex']) assert.ok(inIgnoredDir(i) && !isSourcePath(i), i);
  for (const d of ['README.md', 'docs/guide.mdx', 'ARCHITECTURE.md', 'docs/adr/0001-x.md', 'manual/intro.adoc', 'docs/notes.txt']) assert.ok(isDocPath(d), d);
  for (const n of ['src/a.ts', 'notes.txt', 'package.json']) assert.ok(!isDocPath(n), n);
});

test('documentation systems: sites, API docs, specifications and architecture records, from a file list', () => {
  const files = ['website/docusaurus.config.ts', 'website/docs/intro.mdx', 'mkdocs.yml', 'docs/conf.py', 'typedoc.json', 'api/openapi.yaml', 'docs/adr/0001-record.md', 'Doxyfile', '.storybook/main.ts', 'src/a.ts', 'Sources/App/Documentation.docc/Intro.md'];
  assert.equal(
    docsSystemsLine(detectDocsSystems(files)),
    'Docusaurus (website/docusaurus.config.ts), MkDocs (mkdocs.yml), Sphinx (docs/conf.py), Storybook (.storybook/main.ts), TypeDoc (typedoc.json), DocC (Sources/App/Documentation.docc/), Doxygen (Doxyfile), OpenAPI (api/openapi.yaml), Architecture decision records (docs/adr/)',
  );
  assert.deepEqual(detectDocsSystems(['src/a.ts', 'README.md']), []);
});
