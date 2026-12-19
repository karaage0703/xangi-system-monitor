import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink,link,lstat,open,chmod,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {scanFolders} from '../src/folder-worker.mjs';
import {FolderScans} from '../src/folder-scans.mjs';
import {parseConfig} from '../src/config.mjs';
import {startServer} from '../src/server.mjs';

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'monitor-folders-')),root=join(dir,'root');await mkdir(root);
  t.after(()=>rm(dir,{recursive:true,force:true}));return {dir,root,config:parseConfig({diskPaths:[root]},dir)};
}
async function waitJob(scans,id){for(let i=0;i<150;i++){const job=scans.view(id);if(job.status!=='running')return job;await setTimeout(20);}throw new Error('Folder scan timeout');}

test('folder totals use allocated blocks, avoid symlink traversal and count hardlinks once',async(t)=>{
  const {dir,root}=await fixture(t);await mkdir(join(root,'child'));await writeFile(join(root,'child','small'),Buffer.alloc(8192));await link(join(root,'child','small'),join(root,'hardlink'));
  await mkdir(join(dir,'outside'));await writeFile(join(dir,'outside','secret'),Buffer.alloc(65536));await symlink(join(dir,'outside'),join(root,'outside-link'));await symlink(root,join(root,'cycle'));
  const sparse=await open(join(root,'sparse'),'w');await sparse.truncate(1024**3);await sparse.close();
  const result=scanFolders({path:root});assert.equal(result.status,'complete');assert.equal(result.symlinks,2);assert.equal(result.duplicateLinks,1);
  assert.equal(result.apparentBytes,1024**3+8192);assert.ok(result.bytes<1024**2);
  const paths=[root,join(root,'child'),join(root,'child','small'),join(root,'outside-link'),join(root,'cycle'),join(root,'sparse')];
  const expected=(await Promise.all(paths.map(path=>lstat(path)))).reduce((sum,info)=>sum+info.blocks*512,0);assert.equal(result.bytes,expected);
  assert.equal(result.rows.find(row=>row.name==='outside-link').kind,'symlink');
});

test('limits and mount exclusions report partial or excluded data explicitly',async(t)=>{
  const {root}=await fixture(t);await mkdir(join(root,'mount'));await writeFile(join(root,'mount','data'),Buffer.alloc(8192));await writeFile(join(root,'local'),'local');
  const excluded=scanFolders({path:root,mounts:[join(root,'mount')]});assert.equal(excluded.mounts,1);assert.equal(excluded.rows.find(row=>row.name==='mount').skipped,'mount');assert.equal(excluded.rows.find(row=>row.name==='mount').status,'skipped');assert.equal(excluded.apparentBytes,5);
  const limited=scanFolders({path:root,limits:{maxEntries:1}});assert.equal(limited.status,'partial');assert.equal(limited.reason,'entry-limit');
  const timed=scanFolders({path:root,limits:{maxMs:0}});assert.equal(timed.status,'partial');assert.equal(timed.reason,'time-limit');
});

test('read permission failures affect only the corresponding folder row', async (t) => {
  if (process.getuid?.() === 0) { t.skip('Root bypasses permission restrictions'); return; }
  const {root} = await fixture(t);
  const blocked = join(root,'blocked'), local = join(root,'local');
  await mkdir(blocked); await mkdir(local);
  await writeFile(join(blocked,'data'),'secret'); await writeFile(join(local,'data'),'known');
  await chmod(blocked,0);
  try {
    const result = scanFolders({path:root});
    assert.equal(result.status,'partial');
    assert.equal(result.unreadable,1);
    const byName = new Map(result.rows.map((row) => [row.name,row]));
    assert.equal(byName.get('blocked').status,'unreadable');
    assert.equal(byName.get('blocked').complete,false);
    assert.equal(byName.get('blocked').unreadable,1);
    assert.equal(byName.get('local').status,'complete');
    assert.equal(byName.get('local').complete,true);
    assert.equal(byName.get('local').apparentBytes,5);
  } finally { await chmod(blocked,0o700); }
});

test('elapsed time alone never stops a default scan and progress reports per-row completion', async (t) => {
  const {root} = await fixture(t);
  for (const name of ['one','two']) {
    await mkdir(join(root,name));
    await writeFile(join(root,name,'payload'),'data');
  }
  let time = 0;
  t.mock.method(performance,'now',() => time += 20000);
  const snapshots = [];
  const result = scanFolders({path:root}, (current) => snapshots.push(current));
  assert.equal(result.status,'complete');
  assert.ok(result.elapsedMs > 15000);
  assert.equal(result.entries,4);
  assert.equal(result.apparentBytes,8);
  const mixed = snapshots.find(({rows}) => rows.some((row) => row.status === 'complete') &&
    rows.some((row) => row.status === 'running'));
  assert.ok(mixed);
  assert.equal(mixed.rows.find((row) => row.status === 'running').complete,false);
  assert.ok(result.rows.every((row) => row.status === 'complete' && row.complete));
});

test('a deep branch leaves other rows complete', async (t) => {
  const {root} = await fixture(t);
  await mkdir(join(root,'deep',...Array(66).fill('next')), {recursive:true});
  await writeFile(join(root,'local'),'known');
  const result = scanFolders({path:root});
  assert.equal(result.status,'partial');
  assert.equal(result.reason,'depth-limit');
  assert.equal(result.rows.find((row) => row.name === 'deep').status,'partial');
  assert.equal(result.rows.find((row) => row.name === 'local').status,'complete');
});

test('opening a replaced root rejects stale inode and symlink targets', async (t) => {
  const {dir,root} = await fixture(t);
  const expected = await lstat(root, {bigint:true});
  await rename(root, join(dir,'old'));
  await mkdir(root);
  await writeFile(join(root,'replacement'),'skip');
  const replaced = scanFolders({path:root,expected});
  assert.equal(replaced.status,'partial');
  assert.equal(replaced.reason,'unreadable');
  assert.deepEqual(replaced.rows,[]);
  await rename(root, join(dir,'replacement'));
  await symlink(join(dir,'old'),root);
  const viaLink = scanFolders({path:root,expected});
  assert.equal(viaLink.status,'partial');
  assert.deepEqual(viaLink.rows,[]);
});

test('large flat folders return the largest 100 rows with a truthful omitted count',async(t)=>{
  const {root}=await fixture(t);await Promise.all(Array.from({length:110},(_,index)=>writeFile(join(root,`file-${index}`),Buffer.alloc(index*100))));
  const result=scanFolders({path:root});assert.equal(result.status,'complete');assert.equal(result.rowCount,110);assert.equal(result.omittedRows,10);assert.equal(result.rows.length,100);
  assert.ok(result.rows.every((row,index)=>index===0||result.rows[index-1].bytes>=row.bytes));
});

test('manager validates allowed roots, symlinks and file paths and supports drill-down',async(t)=>{
  const {dir,root,config}=await fixture(t);await mkdir(join(root,'child'));await writeFile(join(root,'child','data'),'hello');await mkdir(join(dir,'outside'));await symlink(join(dir,'outside'),join(root,'escape'));
  const scans=new FolderScans();t.after(()=>scans.close());
  await assert.rejects(scans.start(config,{root:join(dir,'outside')}),{status:403});
  await assert.rejects(scans.start(config,{root,path:join(root,'escape')}),{status:403});
  await assert.rejects(scans.start(config,{root,path:join(dir,'outside')}),{status:403});
  await assert.rejects(scans.start(config,{root,path:join(root,'child','data')}),{status:400});
  await assert.rejects(scans.start(config,{root,limits:{maxEntries:999999999}}),{status:400});
  const started=await scans.start(config,{root});assert.equal(started.status,'running');const result=await waitJob(scans,started.id);assert.equal(result.status,'complete');assert.ok(result.rows.some(row=>row.name==='child'));
  const child=await scans.start(config,{root,path:join(root,'child')});const nested=await waitJob(scans,child.id);assert.equal(nested.rows[0].name,'data');assert.equal(nested.apparentBytes,5);
});

test('manager bounds concurrency, cancels jobs and closes workers',async(t)=>{
  const {root,config}=await fixture(t);await mkdir(join(root,'child'));await Promise.all(Array.from({length:500},(_,i)=>writeFile(join(root,`item-${i}`),'test')));
  const scans=new FolderScans();t.after(()=>scans.close());const [job,duplicate]=await Promise.all([scans.start(config,{root}),scans.start(config,{root})]);
  assert.equal(duplicate.id,job.id);
  await assert.rejects(scans.start(config,{root,path:join(root,'child')}),{status:409});
  const [cancelled, repeated]=await Promise.all([scans.cancel(job.id),scans.cancel(job.id)]);
  assert.equal(cancelled.status,'partial');assert.equal(cancelled.reason,'cancelled');assert.deepEqual(repeated,cancelled);
  const next=await scans.start(config,{root});await scans.close();assert.equal(scans.view(next.id).status,'partial');
  await assert.rejects(scans.start(config,{root}),{status:503});assert.throws(()=>scans.view('not-a-job'),{status:404});
});

test('running time does not reduce the result retention window', async (t) => {
  const {root,config} = await fixture(t);
  const scans = new FolderScans();
  t.after(() => scans.close());
  let now = Date.now();
  t.mock.method(Date,'now',() => now);
  const started = await scans.start(config,{root});
  now += 11 * 60000;
  const result = await waitJob(scans,started.id);
  assert.equal(result.status,'complete');
  assert.equal(result.finishedAt,now);
  assert.equal(scans.view(started.id).status,'complete');
  now += 11 * 60000;
  assert.throws(() => scans.view(started.id),{status:404});
});

test('HTTP scanning requires authentication, validates JSON/origin and preserves health',async(t)=>{
  const {root,config}=await fixture(t);await writeFile(join(root,'test'),'fixture');const token='z'.repeat(32);const server=await startServer(config,token);t.after(server.close);
  const request=(path,method='GET',body,headers={})=>fetch(`${server.baseUrl}/api/${path}`,{method,headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
  assert.equal((await fetch(`${server.baseUrl}/api/disk-scan`)).status,401);
  assert.equal((await request('disk-scan','POST',{root},{Origin:'https://elsewhere.invalid'})).status,403);
  assert.equal((await request('disk-scan','POST',{root},{'Content-Type':'text/plain'})).status,415);
  assert.equal((await request('disk-scan','POST',{root:'x'.repeat(17000)})).status,413);
  const response=await request('disk-scan','POST',{root});assert.equal(response.status,202);const job=await response.json();
  assert.equal((await request('health')).status,200);
  let result;for(let i=0;i<100;i++){result=await(await request(`disk-scan?id=${job.id}`)).json();if(result.status!=='running')break;await setTimeout(20);}assert.equal(result.status,'complete');assert.equal(result.rows[0].name,'test');
  assert.equal((await request(`disk-scan?id=${job.id}`,'DELETE')).status,200);assert.equal((await request('disk-scan?id=unknown')).status,404);
});
