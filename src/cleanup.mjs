import { fileURLToPath } from 'node:url';
import { mkdir, rename, writeFile, rm } from 'node:fs/promises';
import { helper, investigate, newReview } from './review.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { aiClient } from './ai.mjs';

const run = promisify(execFile);
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const keyPattern = /^[0-9a-f]{16}$/;
const sha = (text) => createHash('sha256').update(text).digest('hex');

async function optional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function bodyOf(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    fail(415, 'JSONを指定してください。');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > 8192) {
      req.resume();
      fail(413, '選択件数が多すぎます。');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail(400, 'JSONを確認してください。');
  }
}

export function cleanupService(workspace, env = process.env) {
  const enabled = env.XANGI_SYSTEM_MONITOR_CLEANUP === '1';
  const root = join(workspace, '.xangi', 'disk-cleanup');
  const tool = join(workspace, 'skills', 'xs-disk-cleanup', 'scripts', 'disk.py');
  const reportFile = join(root, 'analysis.json');
  async function report() {
    try {
      const data = JSON.parse(await optional(reportFile));
      if (
        data?.version === 1 &&
        Array.isArray(data.top) &&
        Array.isArray(data.curve) &&
        Array.isArray(data.duplicates) &&
        data.groups
      )
        return data;
    } catch {
      /* A damaged snapshot must not block access to cleanup. */
    }
    return null;
  }
  let review = null;
  let operation = null,
    notice = '',
    lastRequest = 0,
    lastAnalysis = 0;
  const ai =
    enabled && env.XANGI_SYSTEM_MONITOR_REVIEW === '1' && env.XANGI_EXTENSION_HOST_URL
      ? aiClient({
          XANGI_EXTENSION_HOST_URL: env.XANGI_EXTENSION_HOST_URL,
          XANGI_TOKEN: env.XANGI_TOKEN,
        })
      : null;

  async function current() {
    const raw = await optional(join(root, 'monitor.json'));
    if (!raw) return null;
    const { key, hash } = JSON.parse(raw);
    if (!keyPattern.test(key)) return null;
    const dir = join(root, key);
    if ((await optional(join(dir, 'result'))) !== null) return null;
    const text = await optional(join(dir, 'plan.json'));
    if (!text || sha(text) !== hash) fail(409, '確認票が変更されています。再調査してください。');
    const { data, created } = JSON.parse(text);
    const age = Date.now() / 1000 - created;
    if (data.key !== key || !(age >= 0 && age < 86400)) return null;
    return { data, hash };
  }

  async function history() {
    const entries = [];
    let dirs;
    try {
      dirs = await readdir(root, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    for (const dir of dirs.filter((d) => d.isDirectory() && keyPattern.test(d.name))) {
      const folder = join(root, dir.name);
      const file = join(folder, 'result');
      const log = await optional(file);
      if (!log) continue;
      try {
        const records = log
          .trim()
          .split('\n')
          .map((s) => JSON.parse(s));
        const { data } = JSON.parse(await readFile(join(folder, 'plan.json'), 'utf8'));
        const items = records[0].ids.map((id) => {
          const row = data.items.find((x) => x.id === id);
          return {
            name: row.name,
            restore: row.restore,
            status: records.at(-1)[id] === '削除確認済み' ? '削除済み' : '未処理または要確認',
          };
        });
        entries.push({ date: (await stat(file)).mtime.toISOString(), items });
      } catch {
        notice = '読み取れない実行記録があります。';
      }
    }
    return entries.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 20);
  }

  function start(task) {
    notice = '';
    operation = task()
      .catch(() => {
        notice = '処理を完了できませんでした。候補の変更や実行履歴を確認してください。';
      })
      .finally(() => {
        operation = null;
      });
  }

  async function handle(req, send) {
    if (!enabled)
      return send(req.method === 'GET' ? 200 : 403, {
        enabled: false,
        plan: null,
        history: [],
        running: false,
      });
    if (req.method === 'GET') {
      const plan = (await current())?.data ?? null;
      const fs = await statfs(workspace);
      return send(200, {
        enabled,
        plan,
        analysis: operation ? null : await report(),
        history: await history(),
        progress: review ? { ...review.job, serverTime: Date.now() } : null,
        running: !!operation,
        notice,
        reviewAvailable: !!ai,
        free: fs.bavail * fs.bsize,
        total: fs.blocks * fs.bsize,
      });
    }
    if (req.method !== 'POST') fail(405, 'POSTを指定してください。');
    // The host sets its local service origin only on authenticated browser requests.
    if (req.headers.origin !== 'http://' + req.headers.host) fail(403, '拡張画面から操作してください。');
    const body = await bodyOf(req);
    if (typeof body?.cancel === 'string' && Object.keys(body).length === 1) {
      if (!operation || !review || review.job.id !== body.cancel || review.job.state !== 'running')
        fail(409, 'この調査は中止できません。');
      review.job.state = 'stopping';
      review.job.updatedAt = Date.now();
      review.controller.abort();
      send(202, { running: true });
      return;
    }
    if (operation) fail(409, '処理中です。');
    const analysis = body?.analysis === true;
    if ((analysis || (ai && body?.review === true)) && Object.keys(body).length === 1) {
      if (Date.now() - (analysis ? lastAnalysis : lastRequest) < 60000)
        fail(429, '少し待って再調査してください。');
      if (analysis) lastAnalysis = Date.now();
      else lastRequest = Date.now();
      const job = newReview();
      if (analysis) {
        job.steps = [
          'ファイル集計',
          '占有率の計算',
          '重複ファイル照合',
          'Dockerの集計',
          '分析結果を保存',
        ];
        job.notes = job.steps.map(() => '');
      }
      const controller = new AbortController();
      review = { job, controller };
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(900000)]);
      start(async () => {
        try {
          if (analysis) {
            const raw = await helper(
              workspace,
              fileURLToPath(new URL('./analysis.py', import.meta.url)),
              [],
              signal,
              ({ index, note }) => {
                if (Number.isInteger(index) && index >= 0 && index < 4 && typeof note === 'string') {
                  job.index = index;
                  job.notes[index] = note;
                  job.updatedAt = Date.now();
                }
              },
            );
            if (JSON.parse(raw).version !== 1) throw new Error('unexpected report');
            signal.throwIfAborted();
            job.state = 'publishing';
            job.index = 4;
            job.updatedAt = Date.now();
            await mkdir(root, { recursive: true, mode: 0o700 });
            const tmp = reportFile + '.' + job.id;
            await writeFile(tmp, raw, { mode: 0o600, flag: 'wx' });
            try {
              await rename(tmp, reportFile);
            } finally {
              await rm(tmp, { force: true });
            }
            job.state = 'done';
            notice = '容量分析を更新しました。';
            return;
          }
          const key = await investigate({ workspace, tool, root, ai, job, signal });
          if ((await current())?.data.key !== key) throw new Error('not published');
          job.state = 'done';
          notice = '候補を更新しました。';
        } catch (err) {
          job.state = controller.signal.aborted ? 'cancelled' : 'error';
          if (controller.signal.aborted) {
            if (analysis) lastAnalysis = 0;
            else lastRequest = 0;
          }
          notice = controller.signal.aborted
            ? '調査を中止しました。'
            : signal.aborted
              ? '調査を15分で打ち切りました。'
              : job.steps[job.index] + 'で処理が止まりました。再調査してください。';
          if (err.message === 'close unconfirmed') notice += ' 親AIの停止は未確認です。';
        } finally {
          job.finishedAt = job.updatedAt = Date.now();
        }
      });
    } else {
      const { ids, key, confirm } = body ?? {};
      if (
        confirm !== true ||
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 100 ||
        ids.some((x) => typeof x !== 'string' || !/^D[1-9]\d*$/.test(x)) ||
        new Set(ids).size !== ids.length ||
        Object.keys(body).length !== 3
      )
        fail(400, '選択内容を確認してください。');
      const plan = await current();
      if (
        operation ||
        !plan ||
        plan.data.key !== key ||
        !ids.every((id) => plan.data.items.some((x) => x.id === id && x.enabled === true))
      )
        fail(409, '候補を更新してください。');
      review = null;
      start(async () => {
        const { stdout } = await run(
          'uv',
          [
            'run',
            '--no-project',
            'python',
            '-I',
            tool,
            'apply',
            key,
            ...ids,
            '--expected',
            plan.hash,
            '--execute',
          ],
          { cwd: workspace, env: { ...process.env, WORKSPACE_PATH: workspace }, timeout: 900000 },
        );
        const result = JSON.parse(stdout);
        const complete = ids.every((id) => result.result[id] === '削除確認済み');
        notice =
          (complete ? '削除を確認しました。' : '未処理の項目があります。') +
          ' 空きの増減 ' +
          result.deltaGiB +
          ' GiB';
      });
    }
    send(202, { running: true });
  }
  return {
    handle,
    close: async () => {
      review?.controller.abort();
      await operation;
    },
  };
}
