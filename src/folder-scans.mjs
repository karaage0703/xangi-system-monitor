import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { parseMounts } from './disks.mjs';

const retentionMs = 600000;
const error = (message,status=400) => Object.assign(new Error(message),{status});
const within = (root,path) => { const part=relative(root,path);return part==='' || (!part.startsWith('../') && part!=='..' && !isAbsolute(part)); };

export class FolderScans {
  constructor(limits={}) { this.jobs=new Map();this.limits=limits; }

  async start(config,body) {
    if (!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).some((key)=>!['root','path'].includes(key)) ||
        typeof body.root!=='string' || body.root.length>4096 || (body.path!==undefined && (typeof body.path!=='string' || body.path.length>4096))) throw error('監視パスとフォルダを指定してください。');
    let root,path;
    try {
      root=await realpath(body.root);path=await realpath(body.path ?? body.root);
      if ((await lstat(body.path ?? body.root)).isSymbolicLink()) throw error('リンク先のフォルダは走査しません。',403);
    } catch (failure) { if (failure.status) throw failure;throw error('フォルダが存在しないか、参照できません。'); }
    const allowed=await Promise.all(config.diskPaths.map((entry)=>realpath(entry).catch(()=>null)));
    if (!allowed.includes(root) || !within(root,path)) throw error('監視パスの範囲外は走査できません。',403);
    const [base,selected] = await Promise.all([stat(root,{bigint:true}),stat(path,{bigint:true})])
      .catch(() => { throw error('フォルダが存在しないか、参照できません。'); });
    if (!selected.isDirectory()) throw error('フォルダを指定してください。');
    const mounts = parseMounts(await readFile('/proc/self/mountinfo','utf8')).map((entry) => entry.mountPoint);
    if (base.dev !== selected.dev || mounts.some((mount) => mount !== root && within(root,mount) && within(mount,path))) {
      throw error('別のファイルシステムは監視パスへ個別に登録してください。',403);
    }

    // Reserve the slot and start the worker in the same turn.
    if (this.closed) throw error('集計を終了しています。',503);
    const active = [...this.jobs.values()].find((job) => job.status === 'running');
    if (active) {
      if (active.path === path && active.root === root && !Atomics.load(active.cancel,0)) return this.view(active.id);
      throw error('別のフォルダを集計中です。完了を待つか中止してください。',409);
    }
    for (const [id,job] of this.jobs) if (Date.now() - job.finishedAt > retentionMs) this.jobs.delete(id);
    while (this.jobs.size >= 8) this.jobs.delete(this.jobs.keys().next().value);

    const id = randomUUID(), cancel = new Int32Array(new SharedArrayBuffer(4));
    const job = { id,root,path,status:'running',createdAt:Date.now(),rows:[],bytes:0,apparentBytes:0,entries:0,unreadable:0,cancel };
    const worker = new Worker(new URL('./folder-worker.mjs', import.meta.url), {
      workerData:{ root,path,expected:{dev:selected.dev,ino:selected.ino},
        expectedRoot:{dev:base.dev,ino:base.ino},mounts,limits:this.limits,cancel:cancel.buffer },
    });
    this.jobs.set(id,job);

    let result, failure = 'worker-exit';
    worker.on('message',(message) => {
      if (message.event === 'progress') Object.assign(job,message.result);
      else if (message.event === 'result') result = message.result;
      else if (message.event === 'error') failure = 'unreadable';
    });
    worker.on('error',() => { failure = 'worker-error'; });
    job.done = new Promise((resolve) => worker.once('exit',() => {
      if (result) Object.assign(job,result);
      else {
        job.status = 'partial';
        job.reason = Atomics.load(cancel,0) ? 'cancelled' : failure;
        job.rows = job.rows.map((row) => row.status === 'running' ? { ...row,status:'partial' } : row);
      }
      job.finishedAt = Date.now();
      resolve();
    }));
    return this.view(id);
  }

  view(id) {
    const job=this.jobs.get(id);
    if (!job || (job.finishedAt !== undefined && Date.now() - job.finishedAt > retentionMs)) {
      this.jobs.delete(id);
      throw error('集計結果がありません。もう一度集計してください。',404);
    }
    const { cancel,done,...view }=job;
    return view;
  }

  async cancel(id) {
    const job=this.jobs.get(id);
    if (!job) throw error('集計結果がありません。',404);
    if (job.status === 'running') Atomics.store(job.cancel,0,1);
    await job.done;
    return this.view(id);
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.jobs.values()].filter((job) => job.status === 'running').map((job) => this.cancel(job.id)));
  }
}
