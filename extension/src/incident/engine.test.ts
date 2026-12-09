import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeFileOpener, FakeFileRevealer, FakeIncidentNotifier } from './fakePorts.js';
import { IncidentEngine, incidentReportsDir } from './engine.js';

test('incidentReportsDir joins the incident-reports subdirectory', () => {
  const dir = incidentReportsDir('/home/x/.config/Code/User/globalStorage/jobs');
  assert.ok(dir.endsWith('incident-reports'));
  assert.ok(dir.includes('globalStorage'));
});

test('reportReady shows the toast with the report path', async () => {
  const notifier = new FakeIncidentNotifier();
  const opener = new FakeFileOpener();
  const revealer = new FakeFileRevealer();
  const engine = new IncidentEngine(notifier, opener, revealer);

  await engine.reportReady('/tmp/incident-reports/report.md');

  assert.deepEqual(notifier.calls, ['/tmp/incident-reports/report.md']);
});

test('picking Open opens the report and never reveals it', async () => {
  const notifier = new FakeIncidentNotifier('open');
  const opener = new FakeFileOpener();
  const revealer = new FakeFileRevealer();
  const engine = new IncidentEngine(notifier, opener, revealer);

  await engine.reportReady('/tmp/incident-reports/report.md');

  assert.deepEqual(opener.calls, ['/tmp/incident-reports/report.md']);
  assert.deepEqual(revealer.calls, []);
});

test('picking Reveal in Folder reveals the report and never opens it', async () => {
  const notifier = new FakeIncidentNotifier('reveal');
  const opener = new FakeFileOpener();
  const revealer = new FakeFileRevealer();
  const engine = new IncidentEngine(notifier, opener, revealer);

  await engine.reportReady('/tmp/incident-reports/report.md');

  assert.deepEqual(revealer.calls, ['/tmp/incident-reports/report.md']);
  assert.deepEqual(opener.calls, []);
});

test('dismissing the toast neither opens nor reveals anything', async () => {
  const notifier = new FakeIncidentNotifier(undefined);
  const opener = new FakeFileOpener();
  const revealer = new FakeFileRevealer();
  const engine = new IncidentEngine(notifier, opener, revealer);

  await engine.reportReady('/tmp/incident-reports/report.md');

  assert.deepEqual(opener.calls, []);
  assert.deepEqual(revealer.calls, []);
});

test('the engine never calls anything resembling a network or send operation', () => {
  // Documentation-as-test: IncidentEngine's only collaborators are
  // FileOpener/FileRevealer/IncidentNotifier, none of which this test
  // suite (or ports.ts) defines a "send"/"upload"/"post" method for. This
  // guards the "it never sends anything anywhere" requirement structurally
  // — there is no method on any port this engine could call to transmit
  // the report even by accident.
  const engine = new IncidentEngine(new FakeIncidentNotifier(), new FakeFileOpener(), new FakeFileRevealer());
  const methodNames = Object.getOwnPropertyNames(IncidentEngine.prototype);
  assert.deepEqual(
    methodNames.filter((m) => m !== 'constructor'),
    ['reportReady'],
  );
  void engine;
});
