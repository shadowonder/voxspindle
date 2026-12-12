// Focused 042 regressions for authenticated cache scope, Script run persistence and same-text identity.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './fixtures/controlled-tts.mjs';

const line = 'A sentence long enough for one speech unit.';

function authenticated(vox, name, credential) {
  const config = vox.configurations.create({ name });
  config.credentials.set('account', credential);
  config.services.create({ id: 'gpu-a', name: 'A', kind: 'tts', implementation: 'controlled', endpoint: 'http://gpu-a/v1', model: 'm1',
    authentication: { mode: 'bearer', credentialRef: 'stored:account' } });
  config.voices.create({ id: 'ava', name: 'Ava', serviceId: 'gpu-a', source: { type: 'native', speaker: 'Ava' } });
  config.presets.create({ id: 'narrator', name: 'Narrator', voiceId: 'ava' });
  return config;
}

test('authenticated store keys isolate accounts, rotation, and reopening while unauthenticated keys remain stable', async (t) => {
  const { vox, config: local, log } = await setup(t);
  const directory = await mkdtemp(join(tmpdir(), 'vox042-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const a = authenticated(vox, 'A', 'first-secret');
  const b = authenticated(vox, 'B', 'second-secret');
  let store = await vox.speech.stores.open(directory);
  const speak = async (config) => (await config.speech.stream({ presetId: 'narrator', text: line, store }).collect())[0];
  const first = await speak(a);
  assert.equal((await speak(a)).source, 'cache');
  await store.close();
  store = await vox.speech.stores.open(directory);
  assert.equal((await speak(a)).source, 'cache', 'same configuration can use its reopened store');
  const second = await speak(b);
  assert.equal(second.source, 'generated');
  assert.notEqual(first.key, second.key);
  assert.equal((await b.speech.lookup({ presetId: 'narrator', text: line, store })).complete, true);
  assert.equal((await a.speech.lookup({ presetId: 'narrator', text: line, store })).complete, true);
  a.credentials.set('account', 'rotated-secret');
  assert.equal((await a.speech.lookup({ presetId: 'narrator', text: line, store })).complete, false);
  assert.equal((await speak(a)).source, 'generated');
  assert.equal(log.calls.length, 3);
  const reopenedConfig = authenticated(vox, 'A reopened', 'rotated-secret');
  assert.equal((await speak(reopenedConfig)).source, 'generated', 'a new Configuration cannot claim an older authenticated scope');
  const legacy = local.speech.identity({ presetId: 'narrator', text: line }).key;
  await local.speech.stream({ presetId: 'narrator', text: line, store }).drain();
  assert.equal((await store.get(legacy)).key, legacy, 'unauthenticated local-service key stays readable');
  assert.equal((await speak(local)).source, 'cache');
});

test('externally resolved credentials conservatively bypass automatic reuse', async (t) => {
  const { vox, config, log } = await setup(t);
  const store = vox.speech.stores.memory();
  config.services.update('gpu-a', { authentication: { mode: 'bearer', credentialRef: 'env:VOX042_TEST_SECRET' } });
  process.env.VOX042_TEST_SECRET = 'first-secret';
  t.after(() => { delete process.env.VOX042_TEST_SECRET; });
  const speak = async () => (await config.speech.stream({ presetId: 'narrator', text: line, store }).collect())[0];
  assert.equal((await speak()).source, 'generated');
  process.env.VOX042_TEST_SECRET = 'second-secret';
  assert.equal((await speak()).source, 'generated');
  assert.equal((await config.speech.lookup({ presetId: 'narrator', text: line, store })).complete, false);
  assert.equal(log.calls.length, 2);
});

test('a failed Script audio write keeps delivered synthesis but persists a failed segment without invalid audio', async (t) => {
  const { vox, config, hold } = await setup(t);
  const directory = await mkdtemp(join(tmpdir(), 'vox042-run-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = await vox.workspaces.create(join(directory, 'work'), { configuration: config });
  const script = vox.scripts.create({ text: line, narrator: { presetId: 'narrator' } });
  const release = hold(line);
  const stream = workspace.scripts.stream(script, { run: { save: true }, retain: true, cache: 'bypass' });
  const manifest = await stream.manifest;
  const runId = (await workspace.runs.list())[0].id;
  const segmentId = manifest.plan.segments.find((part) => !part.omitted).id;
  await mkdir(join(directory, 'work', 'runs', runId, `${segmentId}.wav`));
  release();
  const [delivered] = await stream.collect();
  assert.equal(delivered.status, 'completed');
  assert.ok(delivered.bytes?.length);
  const run = await stream.run();
  const reopened = await workspace.runs.get(runId);
  for (const result of [run, reopened]) {
    assert.equal(result.status, 'failed');
    assert.equal(result.segments[0].status, 'failed');
    assert.equal(result.segments[0].error.stage, 'persistence');
    assert.equal(result.segments[0].audio, undefined);
  }
});

test('same text with changed assignment or voice settings has a distinct operation and effective identity', async (t) => {
  const { vox, config } = await setup(t);
  const workspace = vox.workspaces.transient({ configuration: config });
  const script = vox.scripts.create({ text: line, narrator: { presetId: 'narrator' } });
  const first = workspace.scripts.stream(script, { cache: 'bypass' });
  const before = await first.manifest;
  const changed = vox.scripts.assign(script, { start: 0, end: line.length }, { target: { voiceId: 'ben' } }).script;
  const second = workspace.scripts.stream(changed, { cache: 'bypass' });
  const after = await second.manifest;
  assert.equal(before.source.sha256, after.source.sha256);
  assert.notEqual(before.operation, after.operation);
  assert.equal(before.source.script.revision, after.source.script.revision, 'assignment changes need operation and settings checks even at the same revision');
  assert.notEqual(before.units[0].fingerprint, after.units[0].fingerprint);
  config.voices.update('ben', { source: { type: 'native', speaker: 'Eric' } });
  const third = workspace.scripts.stream(changed, { cache: 'bypass' });
  const settings = await third.manifest;
  assert.equal(after.source.sha256, settings.source.sha256);
  assert.notEqual(after.operation, settings.operation);
  assert.notEqual(after.units[0].fingerprint, settings.units[0].fingerprint);
  first.cancel(); second.cancel(); third.cancel();
  await Promise.all([first.done, second.done, third.done]);
});
