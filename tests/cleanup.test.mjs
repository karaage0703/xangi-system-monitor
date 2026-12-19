import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';
import { parseConfig } from '../src/config.mjs';

async function setup(t, enabled = true, extra = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'monitor-test-'));
  const key = '1234567890abcdef';
  const dir = join(workspace, '.xangi/disk-cleanup', key);
  const tool = join(workspace, 'skills/xs-disk-cleanup/scripts');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  await mkdir(tool, { recursive: true });
  const plan = JSON.stringify({
    created: Date.now() / 1000,
    data: {
      key,
      items: [
        { id: 'D1', name: 'example', enabled: true, restore: 'restore' },
        { id: 'D2', name: 'protected', enabled: false },
      ],
    },
  });
  await writeFile(join(dir, 'plan.json'), plan);
  const hash = createHash('sha256').update(plan).digest('hex');
  await writeFile(join(dir, '../monitor.json'), JSON.stringify({ key, hash }));
  await writeFile(
    join(tool, 'disk.py'),
    `import json, pathlib, sys
assert sys.argv[1:]==['apply','${key}','D1','--expected','${hash}','--execute']
pathlib.Path('.xangi/disk-cleanup/${key}/result').write_text(json.dumps({'ids':['D1']})+'\\n'+json.dumps({'D1':'削除確認済み'}))
print(json.dumps({'result':{'D1':'削除確認済み'},'deltaGiB':0}))
`,
  );
  const token = 'a'.repeat(32);
  const server = await startServer(parseConfig({}, workspace), token, {
    workspace,
    cleanupEnv: { ...extra, XANGI_SYSTEM_MONITOR_CLEANUP: enabled ? '1' : '0' },
  });
  t.after(server.close);
  const url = server.baseUrl + '/api/cleanup';
  const headers = { authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const get = async () => (await fetch(url, { headers })).json();
  const post = (body, origin = server.baseUrl) =>
    fetch(url, { method: 'POST', headers: { ...headers, origin }, body: JSON.stringify(body) });
  return { get, post, url, dir, tool, workspace, body: { key, ids: ['D1'], confirm: true } };
}

test('cleanup requires opt-in and authentication', async (t) => {
  const { get, post, body, url } = await setup(t, false);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await get()).enabled, false);
  assert.equal((await post(body)).status, 403);
});
test('foreign, missing confirmation, injected targets and stale approvals fail closed', async (t) => {
  const { get, post, body, dir } = await setup(t);
  assert.equal((await post(body, 'https://elsewhere.invalid')).status, 403);
  for (const invalid of [
    { confirm: false },
    { path: '/tmp/x' },
    { ids: [] },
    { ids: ['D1', 'D1'] },
    { ids: ['D2'] },
    { ids: ['D3'] },
    { key: 'wrong' },
  ]) {
    assert.ok((await post({ ...body, ...invalid })).status >= 400);
  }
  assert.equal((await get()).history.length, 0);
  const p = join(dir, 'plan.json');
  await writeFile(p, (await readFile(p, 'utf8')) + ' ');
  assert.equal((await post(body)).status, 409);
});
test(
  'only confirmed IDs reach the helper, one time with history',
  { skip: spawnSync('uv', ['--version']).status !== 0 },
  async (t) => {
    const { get, post, body } = await setup(t);
    assert.equal((await post(body)).status, 202);
    assert.equal((await post({ cancel: 'stale' })).status, 409);
    assert.equal((await post(body)).status, 409);
    for (let i = 0; i < 100 && (await get()).running; i++) await wait(50);
    const result = await get();
    assert.equal(result.plan, null);
    assert.equal(result.history[0].items[0].name, 'example');
    assert.equal((await post(body)).status, 409);
  },
);

test('cancel only the current investigation, keep original plan, allow retry', async (t) => {
  const { get, post, body, tool } = await setup(t, true, {
    XANGI_SYSTEM_MONITOR_REVIEW: '1',
    XANGI_EXTENSION_HOST_URL: 'http://127.0.0.1:1',
  });
  await writeFile(
    join(tool, 'disk.py'),
    'import time,sys\nprint(\'{"stage":"disk","count":42}\',file=sys.stderr,flush=True)\ntime.sleep(12)',
  );
  for (let n = 0; n < 2; n++) {
    assert.equal((await post({ review: true })).status, 202);
    for (let i = 0; i < 100 && !(await get()).progress.notes[0]; i++) await wait(30);
    const { progress } = await get();
    assert.match(progress.notes[0], /42/);
    assert.equal((await post(body)).status, 409);
    assert.equal((await post({ cancel: 'wrong' })).status, 409);
    const cancel = progress.id;
    assert.equal((await post({ cancel }, 'https://example.invalid')).status, 403);
    assert.equal((await post({ cancel })).status, 202);
    for (let i = 0; i < 100 && (await get()).running; i++) await wait(30);
    const result = await get();
    assert.equal(result.progress.state, 'cancelled');
    assert.equal(result.plan.key, body.key);
    assert.equal((await post({ cancel })).status, 409);
  }
});

test('private inventory and AI response pass through all five stages', async (t) => {
  const { investigate, newReview } = await import('../src/review.mjs');
  const { workspace, tool, dir } = await setup(t);
  const path = join(tool, 'disk.py');
  await writeFile(
    path,
    `import sys,json
if sys.argv[1]=='scan':
 print('{"stage":"docker","count":2,"warnings":0}',file=sys.stderr)
 print('{"images":{},"sizes":{"/tmp":123}}')
elif sys.argv[1]=='prepare':
 assert json.load(open(sys.argv[3]))['items']==[]
 print('1234567890abcdef')
else: assert sys.argv[1:]==['monitor','1234567890abcdef']`,
  );
  const job = newReview();
  let inventory;
  const ai = {
    async run(msg, signal, activity) {
      assert.equal(job.index, 3);
      activity();
      inventory = join(workspace, msg.match(/\.xangi\/disk-cleanup\/review-\w+\/inventory.json/)[0]);
      assert.equal(JSON.parse(await readFile(inventory)).sizes['/tmp'], 123);
      await writeFile(join(inventory, '../review.json'), '{"items":[]}');
    },
  };
  assert.equal(
    await investigate({
      workspace,
      tool: path,
      root: join(dir, '..'),
      ai,
      job,
      signal: AbortSignal.timeout(5000),
    }),
    '1234567890abcdef',
  );
  assert.equal(job.index, 4);
  assert.ok(job.notes.every(Boolean));
  await assert.rejects(readFile(inventory), { code: 'ENOENT' });
});

test('analysis is local, authenticated, exclusive, and preserves previous results on cancel', async (t) => {
  const { get, post, dir, body } = await setup(t);
  const previous = { version: 1, top: [], curve: [], duplicates: [], groups: {} };
  await writeFile(join(dir, '../analysis.json'), JSON.stringify(previous));
  assert.equal((await post({ analysis: true }, 'https://external.invalid')).status, 403);
  assert.equal((await post({ analysis: true, path: '/tmp' })).status, 400);
  assert.equal((await post({ analysis: true })).status, 202);
  const { progress } = await get();
  assert.equal(progress.steps[0], 'ファイル集計');
  assert.equal((await post(body)).status, 409);
  assert.equal((await post({ cancel: progress.id })).status, 202);
  for (let i = 0; i < 100 && (await get()).running; i++) await wait(20);
  const result = await get();
  assert.equal(result.progress.state, 'cancelled');
  assert.deepEqual(result.analysis, previous);
  assert.equal(result.plan.key, body.key);
});
