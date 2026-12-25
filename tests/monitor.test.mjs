import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { parseConfig } from '../src/config.mjs';
import { cpuPercent, memoryFromProc, probeProcess, sample, withTransitions } from '../src/monitor.mjs';
import { acquireCollector, readState, writeState } from '../src/state.mjs';
import { collect } from '../src/collector.mjs';
import { startServer } from '../src/server.mjs';

async function fixture(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'system-monitor-test-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  return { dir, config:parseConfig({ intervalSeconds:1, staleAfterSeconds:2, ...extra }, dir) };
}
async function poll(fn) {
  for (let i = 0; i < 150; i++) { const value = await fn(); if (value) return value; await setTimeout(40); }
  throw new Error('Timed out waiting for disposable process');
}
function launch(args, dir) {
  const child = spawn(process.execPath, [new URL('../src/cli.mjs', import.meta.url).pathname, ...args], {
    cwd:dir, env:{ ...process.env, XANGI_SYSTEM_MONITOR_CONFIG:join(dir, 'config.json'), XANGI_EXTENSION_AUTH_TOKEN:'a'.repeat(32) }, stdio:['pipe','pipe','pipe'],
  });
  child.on('error', () => {});
  let stdout = '', stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  return { child, stdout:() => stdout, stderr:() => stderr };
}

test('configuration resolves relative paths and rejects ambiguous/invalid inputs', () => {
  const config = parseConfig({ targets:[{ id:'test', pidFile:'test.pid' }] }, '/tmp/example');
  assert.equal(config.targets[0].pidFile, '/tmp/example/test.pid');
  for (const value of [null, [], { intervalSeconds:0 }, { intervalSeconds:'5' }, { staleAfterSeconds:1 }, { diskPaths:[] },
    { targets:[{ id:12, pidFile:'a' }] }, { targets:[{ id:'same', pidFile:'a' }, { id:'same', pidFile:'b' }] },
    { thresholds:{ cpuPercent:101 } }, { thresholds:[] }, { typo:true }]) assert.throws(() => parseConfig(value, '/tmp/example'));
});

test('CPU measures interval deltas and memory uses available memory including cache', () => {
  assert.equal(cpuPercent({idle:50,total:100}, {idle:70,total:200}), 80);
  assert.equal(cpuPercent({idle:50,total:100}, {idle:50,total:100}), null);
  assert.deepEqual(memoryFromProc('MemTotal:       1000 kB\nMemAvailable:   400 kB\n'), { totalBytes:1024000, availableBytes:409600, usedBytes:614400, usedPercent:60 });
  assert.throws(() => memoryFromProc('MemTotal: 1000 kB'));
});

test('process probe distinguishes live, stopped, missing and malformed PID files', async (t) => {
  const { dir } = await fixture(t);
  const target = { id:'test', pidFile:join(dir,'process.pid') };
  assert.equal((await probeProcess(target)).status, 'missing');
  await writeFile(target.pidFile, String(process.pid));
  assert.equal((await probeProcess(target)).status, 'running');
  for (const pid of ['0', '-1', '12abc', '', '2147483648', '{}']) {
    await writeFile(target.pidFile, pid); assert.equal((await probeProcess(target)).status, 'unknown');
  }
  const child = spawn(process.execPath, ['-e','setInterval(()=>{},1000)']);
  const exited = once(child, 'exit');
  await writeFile(target.pidFile, String(child.pid)); child.kill('SIGTERM'); await exited;
  assert.equal((await probeProcess(target)).status, 'stopped');
});

test('transitions record warning and recovery once, retain only 100 events', async (t) => {
  const { config } = await fixture(t);
  const { snapshot } = await sample(config);
  snapshot.cpu.usedPercent = 20;
  let state = withTransitions(snapshot, null, config.thresholds);
  snapshot.cpu.usedPercent = 95;
  state = withTransitions(snapshot, state, config.thresholds);
  assert.equal(state.events.filter((e) => e.id === 'cpu').length, 1);
  state = withTransitions(snapshot, state, config.thresholds);
  assert.equal(state.events.filter((e) => e.id === 'cpu').length, 1);
  snapshot.cpu.usedPercent = 10;
  state = withTransitions(snapshot, state, config.thresholds);
  assert.equal(state.events.at(-1).to, 'ok');
  for (let i = 0; i < 110; i++) { snapshot.cpu.usedPercent = i % 2 ? 95 : 10; state = withTransitions(snapshot, state, config.thresholds); }
  assert.equal(state.events.length, 100);
  assert.equal(withTransitions(snapshot, state, config.thresholds).events.length, 100);
});

test('state distinguishes missing, fresh, stale, corrupt and future data; uses private file mode', async (t) => {
  const { config } = await fixture(t);
  assert.equal((await readState(config)).status, 'missing');
  const snapshot = await collect(config, { once:true });
  const at = Date.parse(snapshot.collectedAt);
  assert.equal((await readState(config, at + 1999)).status, 'fresh');
  assert.equal((await readState(config, at + 2000)).status, 'stale');
  assert.equal((await readState(config, at - 10000)).status, 'invalid');
  assert.equal((await stat(join(config.stateDir,'snapshot.json'))).mode & 0o777, 0o600);
  await writeFile(join(config.stateDir,'snapshot.json'), '{');
  assert.equal((await readState(config)).status, 'invalid');
  await writeState(config, { ...snapshot, checks:[null] });
  assert.equal((await readState(config)).status, 'invalid');
  await writeState(config, snapshot);
  assert.equal((await readState(config)).status, 'fresh');
});

test('unavailable disks and process data stay unknown instead of healthy', async (t) => {
  const { config } = await fixture(t, { diskPaths:['/does-not-exist/system-monitor'], targets:[{ id:'absent', pidFile:'missing.pid' }] });
  const snapshot = await collect(config, { once:true });
  assert.equal(snapshot.disks[0].status, 'unknown');
  assert.equal(snapshot.checks.find((c) => c.id.startsWith('disk:')).status, 'unknown');
  assert.equal(snapshot.checks.find((c) => c.id === 'process:absent').status, 'warning');
});

test('collector locks resolve symlinks and release cleanly', async (t) => {
  const { dir, config } = await fixture(t);
  const release = await acquireCollector(config);
  await assert.rejects(acquireCollector(config), { code:'EADDRINUSE' });
  await symlink(config.stateDir, join(dir, 'alias'));
  await assert.rejects(acquireCollector({ ...config, stateDir:join(dir,'alias') }), { code:'EADDRINUSE' });
  await release();
  await (await acquireCollector(config))();
});

test('HTTP service authenticates every route and stays ready when collector is missing', async (t) => {
  const { config } = await fixture(t);
  const token = 'x'.repeat(32);
  const server = await startServer(config, token); t.after(server.close);
  const request = (path, options = {}) => fetch(`${server.baseUrl}${path}`, { headers:{ Authorization:`Bearer ${token}` }, ...options });
  assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 401);
  assert.equal((await request('/', { headers:{ Authorization:'Bearer wrong' } })).status, 401);
  assert.deepEqual(await (await request('/api/health')).json(), { ready:true, collectorStatus:'missing' });
  assert.equal((await (await request('/api/status')).json()).status, 'missing');
  assert.equal((await request('/api/status', { method:'POST' })).status, 405);
  assert.equal((await request('/other')).status, 404);
  const malformedStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(server.baseUrl, { path:'http://[', headers:{ Authorization:`Bearer ${token}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error',reject); req.end();
  });
  assert.equal(malformedStatus,400);
  const html = await (await request('/')).text();
  assert.match(html, /System monitor/); assert.ok(!html.includes('/* SCRIPT */'));
  assert.ok(!html.includes(token));
  await collect(config, { once:true });
  assert.equal((await (await request('/api/status')).json()).status, 'fresh');
});

test('collector survives extension EOF; SIGKILL releases lock; stop becomes stale and restart recovers', async (t) => {
  const { dir, config } = await fixture(t);
  await writeFile(join(dir,'config.json'), JSON.stringify({ intervalSeconds:1, staleAfterSeconds:2 }));
  const children = [];
  t.after(async () => { for (const child of children) { if (child.exitCode === null && child.signalCode === null) { const done = once(child,'exit'); child.kill('SIGKILL'); await done; } } });
  const collector = launch(['collect'], dir); children.push(collector.child);
  await poll(async () => (await readState(config)).status === 'fresh');
  const ext = launch(['serve','--workspace',dir], dir); children.push(ext.child);
  const ready = await poll(() => ext.stdout().includes('\n') && JSON.parse(ext.stdout().split('\n')[0]));
  assert.equal(ready.id, 'xangi-system-monitor');
  const exited = once(ext.child,'exit'); ext.child.stdin.end(); await exited;
  const before = (await readState(config)).snapshot.collectedAt;
  await poll(async () => (await readState(config)).snapshot.collectedAt !== before);
  const duplicate = launch(['collect','--once'],dir); children.push(duplicate.child);
  await once(duplicate.child,'exit'); assert.equal(duplicate.child.exitCode,1); assert.match(duplicate.stderr(),/already running/);
  const killed = once(collector.child,'exit'); collector.child.kill('SIGKILL'); await killed;
  await poll(async () => (await readState(config)).status === 'stale');
  const restarted = launch(['collect','--once'],dir); children.push(restarted.child);
  await once(restarted.child,'exit'); assert.equal(restarted.child.exitCode,0, restarted.stderr());
  assert.equal((await readState(config)).status,'fresh');
  assert.match(await readFile(join(config.stateDir,'snapshot.json'),'utf8'),/collectedAt/);
});

test('optional absence is visible without an alert, legacy and required targets still warn', async (t) => {
  const targets = [
    { id:'legacy', processName:'absent-worker-123456' },
    { id:'required', processName:'absent-worker-123456', alertOnStop:true },
    { id:'optional', processName:'absent-worker-123456', alertOnStop:false },
    { id:'file', pidFile:'absent.pid', alertOnStop:false },
    { id:'busy', pid:process.pid, alertOnStop:false, memoryMiB:1 },
    { id:'disabled', pid:process.pid, enabled:false },
  ];
  const { config } = await fixture(t, { targets });
  const snapshot = await collect(config, { once:true });
  assert.equal(snapshot.targets[2].status, 'stopped');
  assert.equal(snapshot.targets[3].status, 'missing');
  assert.deepEqual(snapshot.checks.filter(c => c.id.startsWith('process:')).map(c => [c.id,c.status]), [
    ['process:legacy','warning'], ['process:required','warning'], ['process:optional','ok'],
    ['process:file','ok'], ['process:busy','warning'],
  ]);
  assert.throws(() => parseConfig({ targets:[{id:'bad', pid:1, alertOnStop:'false'}] }, config.baseDir), /alertOnStop/);
});

test('optional targets retain abnormal states and do not emit false recovery events on ordinary exits', async () => {
  const target = { id:'worker', processName:'worker', alertOnStop:false };
  const sample = { cpu:{usedPercent:1}, memory:{usedPercent:1}, disks:[], collectedAt:new Date().toISOString() };
  const check = (result, previous) => withTransitions({ ...sample, targets:[result] }, previous, {});
  const running = check({ ...target, status:'running' });
  const stopped = check(await probeProcess(target, new Map()), running);
  assert.equal(stopped.checks.at(-1).status,'ok');
  assert.deepEqual(stopped.events, []);
  for (const state of ['T','Z']) {
    const result = await probeProcess(target, new Map([[10,{name:'worker',state}]]));
    assert.equal(check(result).checks.at(-1).status,'warning');
  }
  assert.equal(check({...target,status:'stopped',reason:'pid-reused'}).checks.at(-1).status,'warning');
  assert.equal(check({...target,status:'unknown'}).checks.at(-1).status,'unknown');
});
