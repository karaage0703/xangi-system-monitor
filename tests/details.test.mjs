import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { parseConfig } from '../src/config.mjs';
import { effectiveConfig, settingsView } from '../src/settings.mjs';
import { parseMounts, diskDetails } from '../src/disks.mjs';
import { parseProcessStat, readProcess, probeTarget } from '../src/processes.mjs';
import { withTransitions, sample } from '../src/monitor.mjs';
import { collect } from '../src/collector.mjs';
import { readState, writeState } from '../src/state.mjs';
import { startServer } from '../src/server.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-details-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  return { dir, config:parseConfig({ intervalSeconds:1, staleAfterSeconds:2 }, dir) };
}
async function poll(fn) {
  for (let i=0;i<160;i++) { if (await fn()) return; await setTimeout(50); }
  throw new Error('Timed out waiting for settings application');
}
async function apiFixture(t) {
  const context = await fixture(t), token = 'v'.repeat(32);
  const server = await startServer(context.config, token); t.after(server.close);
  return { ...context, server, request:(path, method='GET', body, extra={}) => fetch(`${server.baseUrl}/api/${path}`, {
    method, headers:{ Authorization:`Bearer ${token}`, ...(body ? {'Content-Type':'application/json'} : {}), ...extra }, ...(body ? {body:JSON.stringify(body)} : {}),
  }) };
}

test('custom targets enforce one selector, valid thresholds and stable pinned identity', () => {
  const config = parseConfig({ targets:[{ id:'pid',pid:123,label:'Worker',startedTicks:'456',cpuPercent:200,memoryMiB:512 },{ id:'name',processName:'node',enabled:false }] }, '/tmp');
  assert.equal(config.targets[0].label,'Worker');
  for (const target of [{id:'bad'}, {id:'bad',pid:0}, {id:'bad',pid:'1'}, {id:'bad',pid:1,pidFile:'x'}, {id:'bad',processName:''},
    {id:'bad',processName:'node',startedTicks:'123'}, {id:'bad',pid:1,cpuPercent:-1}, {id:'bad',pid:1,memoryMiB:0}, {id:'bad',pid:1,enabled:'yes'}]) {
    assert.throws(() => parseConfig({targets:[target]},'/tmp'));
  }
});

test('disk details separate used, reserved and available and match mount paths correctly', async (t) => {
  const { dir } = await fixture(t);
  const mounts = parseMounts('1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 8:2 / /data\\040disk ro - xfs /dev/other ro');
  assert.equal(mounts[1].mountPoint,'/data disk'); assert.equal(mounts[1].readOnly,true);
  const disk = await diskDetails(dir,[...mounts,{mountPoint:dir,device:'test-device',filesystem:'testfs',readOnly:false}]);
  assert.equal(disk.status,'ok'); assert.equal(disk.device,'test-device');
  assert.equal(disk.usedBytes + disk.availableBytes + disk.reservedBytes,disk.totalBytes);
  assert.equal(disk.freeBytes,disk.availableBytes + disk.reservedBytes);
  assert.ok(disk.inodeTotal >= disk.inodeFree);
  assert.equal((await diskDetails('/absent-system-monitor-path',mounts)).status,'unknown');
});

test('process details parse parentheses, measure deltas, reject reused PID and aggregate exact names', async () => {
  const fields = ['S', '1', ...Array(25).fill('0')]; fields[11]='10';fields[12]='5';fields[17]='3';fields[19]='1000';fields[21]='20';
  const parsed = parseProcessStat(`42 (worker ) loop) ${fields.join(' ')}`); assert.equal(parsed.name,'worker ) loop');assert.equal(parsed.ticks,15);
  const first = await readProcess(process.pid); await setTimeout(30); const second = await readProcess(process.pid,first);
  assert.equal(typeof second.cpuPercent,'number');assert.ok(second.memoryBytes>0);assert.ok(second.threads>0);
  const reused = await probeTarget({id:'self',pid:process.pid,startedTicks:'0'});assert.equal(reused.status,'stopped');assert.equal(reused.reason,'pid-reused');
  assert.equal((await probeTarget({id:'off',pid:process.pid,enabled:false})).status,'disabled');
  const grouped = await probeTarget({id:'group',processName:first.name},new Map([[first.pid,first]]));assert.equal(grouped.count,1);assert.equal(grouped.processes[0].pid,process.pid);
  assert.equal((await probeTarget({id:'no-match',processName:`${first.name}-wrong`},new Map([[first.pid,first]]))).status,'stopped');
  assert.ok(!('cmdline' in second));assert.ok(!('environ' in second));
});

test('paused processes are distinguished from running', async (t) => {
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const done=once(child,'exit');child.kill('SIGCONT');child.kill('SIGTERM');await done;}});
  child.kill('SIGSTOP');await poll(async()=>(await probeTarget({id:'paused',pid:child.pid})).status==='paused');
  child.kill('SIGCONT');await poll(async()=>(await probeTarget({id:'paused',pid:child.pid})).status==='running');
});

test('history is bounded and retains unavailable samples as gaps', async (t) => {
  const {config}=await fixture(t);const {snapshot}=await sample(config);
  let state;
  for(let i=0;i<200;i++){snapshot.collectedAt=new Date(Date.now()-200000+i*1000).toISOString();snapshot.cpu.usedPercent=i===199?null:10;state=withTransitions(snapshot,state,config.thresholds);}
  assert.equal(state.history.length,180);assert.equal(state.history.at(-1).cpu,null);
});

test('settings API authenticates, rejects cross-origin/invalid updates and serializes concurrent revisions', async (t) => {
  const {config,server,request}=await apiFixture(t);
  assert.equal((await fetch(`${server.baseUrl}/api/config`)).status,401);
  const initial=await(await request('config')).json();const settings={...initial.settings,targets:[{id:'self',pid:process.pid,label:'Visible worker'}]};
  assert.equal((await request('config','PUT',{revision:0,settings},{Origin:'https://elsewhere.invalid'})).status,403);
  assert.equal((await request('config','PUT',{revision:0,settings},{'Content-Type':'text/plain'})).status,415);
  assert.equal((await request('config','PUT',{revision:0,settings:{...settings,stateDir:'/tmp/escape'}})).status,400);
  const responses=await Promise.all([request('config','PUT',{revision:0,settings}),request('config','PUT',{revision:0,settings})]);
  assert.deepEqual(responses.map((response)=>response.status).sort(),[200,409]);
  assert.equal((await effectiveConfig(config)).revision,1);
  assert.equal((await stat(join(config.stateDir,'settings.json'))).mode&0o777,0o600);
  assert.equal((await request('config','PUT',{revision:1,settings:{...settings,staleAfterSeconds:1}})).status,400);
  assert.equal((await effectiveConfig(config)).config.targets[0].label,'Visible worker');
  const restarted=await startServer(config,'y'.repeat(32));t.after(restarted.close);
  const persisted=await(await fetch(`${restarted.baseUrl}/api/config`,{headers:{Authorization:`Bearer ${'y'.repeat(32)}`}})).json();
  assert.equal(persisted.settings.targets[0].label,'Visible worker');assert.equal(persisted.revision,1);
});

test('collector applies saved target edits and thresholds without restart and preserves them on reload', async (t) => {
  const {config,request}=await apiFixture(t),controller=new AbortController();
  const collecting=collect(config,{signal:controller.signal});t.after(async()=>{controller.abort();await collecting;});
  await poll(async()=>(await readState(config)).status==='fresh');
  const settings={...settingsView(config),targets:[{id:'current',pid:process.pid,label:'Changed live',memoryMiB:1}],diskPaths:['/','/tmp']};
  assert.equal((await request('config','PUT',{revision:0,settings})).status,200);
  await poll(async()=>(await readState(config)).snapshot?.settingsRevision===1);
  let snapshot=(await readState(config)).snapshot;assert.equal(snapshot.targets[0].label,'Changed live');assert.equal(snapshot.targets[0].warning,true);assert.equal(snapshot.disks.length,2);
  assert.equal(snapshot.checks.find((check)=>check.id==='process:current').status,'warning');
  settings.targets[0].enabled=false;assert.equal((await request('config','PUT',{revision:1,settings})).status,200);
  await poll(async()=>(await readState(config)).snapshot?.settingsRevision===2);
  snapshot=(await readState(config)).snapshot;assert.equal(snapshot.targets[0].status,'disabled');assert.ok(!snapshot.checks.some((check)=>check.id==='process:current'));
  const saved=JSON.parse(await readFile(join(config.stateDir,'settings.json'),'utf8'));assert.equal(saved.settings.targets[0].enabled,false);
});

test('CLI status uses the saved stale threshold instead of its initial setting', async (t) => {
  const {dir,config,request}=await apiFixture(t);
  await writeFile(join(dir,'config.json'),JSON.stringify({intervalSeconds:1,staleAfterSeconds:20}));
  const settings={...settingsView(config),staleAfterSeconds:2};
  assert.equal((await request('config','PUT',{revision:0,settings})).status,200);
  const {snapshot}=await sample(config);snapshot.collectedAt=new Date(Date.now()-3000).toISOString();
  await writeState(config,withTransitions(snapshot,null,config.thresholds));
  const result=await promisify(execFile)(process.execPath,[new URL('../src/cli.mjs',import.meta.url).pathname,'status'],{env:{...process.env,XANGI_SYSTEM_MONITOR_CONFIG:join(dir,'config.json')}});
  assert.equal(JSON.parse(result.stdout).status,'stale');
});

test('long collection intervals do not delay applying a newly saved interval', async (t) => {
  const {dir,config,request}=await apiFixture(t),controller=new AbortController();
  const longConfig=parseConfig({intervalSeconds:30,staleAfterSeconds:60},dir);
  const collecting=collect(longConfig,{signal:controller.signal});t.after(async()=>{controller.abort();await collecting;});
  await poll(async()=>(await readState(config)).status==='fresh');
  assert.equal((await request('config','PUT',{revision:0,settings:{...settingsView(config),targets:[{id:'reactive',pid:process.pid}]}})).status,200);
  await poll(async()=>(await readState(config)).snapshot?.settingsRevision===1);
  assert.equal((await readState(config)).snapshot.targets[0].id,'reactive');
});
