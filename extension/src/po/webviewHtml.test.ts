import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDecideHtml } from '../decide/webviewHtml.js';
import { buildQuestionHtml } from './webviewHtml.js';

test('the question popup reuses the A7 popup stylesheet verbatim', () => {
  const decideStyle = /<style>[\s\S]*?<\/style>/.exec(buildDecideHtml())![0];
  assert.ok(buildQuestionHtml().includes(decideStyle));
});

test('it is a plain panel: no modal, no network, no external resources', () => {
  const html = buildQuestionHtml();
  assert.ok(!/\b(confirm|alert|prompt)\(/.test(html));
  assert.ok(!/https?:\/\//.test(html));
  assert.ok(!/<script[^>]+src=/.test(html));
  assert.ok(!/fetch\(|XMLHttpRequest/.test(html));
});

test('it renders options, citations, free text, why and pause, and posts A7-shaped answers', () => {
  const html = buildQuestionHtml();
  assert.match(html, /recommended/);
  assert.match(html, /o\.citation/);
  assert.match(html, /Other: write the answer yourself/);
  assert.match(html, /Why\? \(optional\)/);
  assert.match(html, /type: 'pause'/);
  assert.match(html, /kind: 'chosen', option, why: whyText\(\)/);
  assert.match(html, /kind: 'other', text, why: whyText\(\)/);
});

test('keys 1-4 pick an option only as far as the option count, and ignore typing in fields', () => {
  const html = buildQuestionHtml();
  assert.match(html, /ev\.key >= '1' && ev\.key <= '4'/);
  assert.match(html, /n <= current\.question\.options\.length/);
  assert.match(html, /target\.tagName === 'INPUT'/);
});

test('no confidence numbers are shown: PO options carry none', () => {
  assert.ok(!/confidence|toFixed/.test(buildQuestionHtml().split(/<script[^>]*>/)[1]!));
});

test('every dynamic string goes through escapeHtml', () => {
  const script = buildQuestionHtml().split(/<script[^>]*>/)[1]!;
  for (const field of ['q.prompt', 'q.context', 'o.label', 'o.citation.file']) {
    assert.ok(script.includes(`escapeHtml(${field}`), `${field} is not escaped`);
  }
});
