import { readdir, readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { uptime } from 'node:os';

const execute = promisify(execFile);
let units;
async function processUnits() {
  units ??= Promise.all(['CLK_TCK', 'PAGESIZE'].map(async (name) => {
    const { stdout } = await execute('getconf', [name], { timeout: 2000 });
    const value = Number(stdout.trim());
    if (!Number.isFinite(value) || value <= 0) throw new Error('Unable to determine process units');
    return value;
  }));
  return units;
}

export function parseProcessStat(raw) {
  const open = raw.indexOf('('), close = raw.lastIndexOf(')');
  const fields = raw.slice(close + 2).trim().split(/\s+/);
  if (open < 1 || close < open || fields.length < 22) throw new Error('Invalid process data');
  return { pid: Number(raw.slice(0, open).trim()), name: raw.slice(open + 1, close), state: fields[0], ppid: Number(fields[1]),
    ticks: Number(fields[11]) + Number(fields[12]), threads: Number(fields[17]), startedTicks: fields[19], rssPages: Number(fields[21]), nice: Number(fields[16]) };
}

export async function readProcess(pid, previous, now = performance.now()) {
  const [[tickRate, pageSize], raw, status] = await Promise.all([
    processUnits(), readFile(`/proc/${pid}/stat`, 'utf8'), readFile(`/proc/${pid}/status`, 'utf8'),
  ]);
  const data = parseProcessStat(raw);
  const elapsed = previous ? (now - previous.measuredAt) / 1000 : 0;
  const same = previous?.startedTicks === data.startedTicks;
  const cpuPercent = same && elapsed > 0 && data.ticks >= previous.ticks ? Math.round((data.ticks - previous.ticks) / tickRate / elapsed * 1000) / 10 : null;
  return { ...data, measuredAt: now, cpuPercent, memoryBytes: data.rssPages * pageSize,
    uid: Number(status.match(/^Uid:\s+(\d+)/m)?.[1] ?? -1),
    uptimeSeconds: Math.max(0, uptime() - Number(data.startedTicks) / tickRate) };
}

export function publicProcess(data) {
  const { ticks, measuredAt, rssPages, ...view } = data;
  void ticks; void measuredAt; void rssPages;
  return view;
}

export async function scanProcesses(previous = new Map()) {
  const pids = (await readdir('/proc')).filter((name) => /^[1-9]\d*$/.test(name)).map(Number);
  const byPid = new Map(), now = performance.now();
  let unreadable = 0;
  for (let i = 0; i < pids.length; i += 32) {
    await Promise.all(pids.slice(i, i + 32).map(async (pid) => {
      try { byPid.set(pid, await readProcess(pid, previous.get(pid), now)); }
      catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') unreadable++; }
    }));
  }
  const processes = [...byPid.values()].sort((a, b) => (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0) || b.memoryBytes - a.memoryBytes).slice(0, 512).map(publicProcess);
  return { byPid, overview: { total: pids.length, sampled: byPid.size, unreadable, truncated: Math.max(0, byPid.size - processes.length), processes } };
}

export async function probeTarget(target, byPid) {
  const base = { id: target.id, label: target.label ?? target.id, alertOnStop: target.alertOnStop !== false };
  if (target.enabled === false) return { ...base, status: 'disabled', processes: [] };
  let pid = target.pid;
  if (target.pidFile) {
    try {
      const info = await stat(target.pidFile);
      if (!info.isFile() || info.size > 64) return { ...base, status: 'unknown', processes: [] };
      const raw = (await readFile(target.pidFile, 'utf8')).trim();
      if (!/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > 2147483647) return { ...base, status: 'unknown', processes: [] };
      pid = Number(raw);
    } catch (error) { return { ...base, status: error.code === 'ENOENT' ? 'missing' : 'unknown', processes: [] }; }
  }
  let matches;
  if (target.processName) {
    const data = byPid ?? (await scanProcesses()).byPid;
    matches = [...data.values()].filter((process) => process.name === target.processName);
  } else {
    try { matches = [byPid?.get(pid) ?? await readProcess(pid)]; }
    catch (error) { return { ...base, pid, status: ['ENOENT', 'ESRCH'].includes(error.code) ? 'stopped' : 'unknown', processes: [] }; }
  }
  if (target.startedTicks && matches.some((process) => process.startedTicks !== target.startedTicks)) return { ...base, pid, status: 'stopped', reason: 'pid-reused', processes: [] };
  const live = matches.filter((process) => !['Z', 'X', 'x'].includes(process.state));
  const paused = live.length > 0 && live.every((process) => ['T', 't'].includes(process.state));
  return { ...base, ...(pid ? { pid } : {}), ...(live[0] ? { processStartedTicks: live[0].startedTicks } : {}),
    ...(!live.length && matches.length ? { reason: 'dead-process' } : {}),
    status: !live.length ? 'stopped' : paused ? 'paused' : 'running', count: live.length,
    cpuPercent: live.some((process) => process.cpuPercent === null) ? null : live.reduce((sum, process) => sum + process.cpuPercent, 0),
    memoryBytes: live.reduce((sum, process) => sum + process.memoryBytes, 0),
    detailsTruncated: Math.max(0, matches.length - 8), processes: matches.slice(0, 8).map(publicProcess) };
}
