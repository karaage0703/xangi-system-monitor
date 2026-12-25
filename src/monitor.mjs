import { cpus, hostname, platform, uptime, loadavg } from 'node:os';
import { readFile } from 'node:fs/promises';
import { collectDisks } from './disks.mjs';
import { probeTarget, scanProcesses } from './processes.mjs';

export function cpuTimes(values = cpus()) {
  return values.reduce((sum, cpu) => ({
    idle: sum.idle + cpu.times.idle,
    total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0),
  }), { idle: 0, total: 0 });
}

export function cpuPercent(before, after) {
  const total = after.total - before.total;
  if (total <= 0 || after.idle < before.idle) return null;
  return Math.round(Math.max(0, Math.min(100, 100 * (1 - (after.idle - before.idle) / total))) * 10) / 10;
}

export function memoryFromProc(text) {
  const fields = Object.fromEntries([...text.matchAll(/^(MemTotal|MemAvailable):\s+(\d+) kB$/gm)].map((match) => [match[1], Number(match[2]) * 1024]));
  if (!fields.MemTotal || !Number.isFinite(fields.MemAvailable) || fields.MemAvailable > fields.MemTotal) throw new Error('Invalid memory data');
  return { totalBytes: fields.MemTotal, availableBytes: fields.MemAvailable, usedBytes: fields.MemTotal - fields.MemAvailable, usedPercent: Math.round((1 - fields.MemAvailable / fields.MemTotal) * 1000) / 10 };
}

export const probeProcess = probeTarget;

export async function sample(config, previousCpu, previousProcesses) {
  const currentCpu = cpuTimes();
  let memory = null;
  try { memory = memoryFromProc(await readFile('/proc/meminfo', 'utf8')); } catch { /* Explicitly unavailable below. */ }
  const [disks, processes] = await Promise.all([collectDisks(config.diskPaths), scanProcesses(previousProcesses)]);
  const snapshot = {
    schemaVersion: 1, collectedAt: new Date().toISOString(),
    host: { hostname: hostname(), platform: platform(), uptimeSeconds: uptime() },
    cpu: { usedPercent: previousCpu ? cpuPercent(previousCpu, currentCpu) : null, logicalCores: cpus().length, loadAverage: loadavg() },
    memory, disks, targets: await Promise.all(config.targets.map((target) => probeTarget(target, processes.byPid))),
    processOverview: processes.overview,
  };
  return { snapshot, currentCpu, processCache: processes.byPid };
}

function processCheck(target) {
  if (target.status === 'unknown') return 'unknown';
  if (target.warning) return 'warning';
  if (target.status === 'running') return 'ok';
  // Only a clean absence is optional. Keep identity and process-state errors visible.
  if (target.alertOnStop === false && !target.reason &&
      (target.status === 'stopped' || target.status === 'missing')) return 'ok';
  return 'warning';
}

export function checksFor(snapshot, thresholds) {
  return [
    { id: 'cpu', status: snapshot.cpu.usedPercent === null ? 'unknown' : snapshot.cpu.usedPercent >= thresholds.cpuPercent ? 'warning' : 'ok' },
    { id: 'memory', status: !snapshot.memory ? 'unknown' : snapshot.memory.usedPercent >= thresholds.memoryPercent ? 'warning' : 'ok' },
    ...snapshot.disks.map((disk) => ({ id: `disk:${disk.path}`, status: disk.status !== 'ok' ? 'unknown' : disk.usedPercent >= thresholds.diskPercent ? 'warning' : 'ok' })),
    ...snapshot.targets.filter((target) => target.status !== 'disabled').map((target) => ({ id: `process:${target.id}`, status: processCheck(target) })),
  ];
}

export function withTransitions(snapshot, previous, thresholds) {
  const checks = checksFor(snapshot, thresholds);
  const prior = new Map((previous?.checks ?? []).map((check) => [check.id, check.status]));
  const events = (previous?.events ?? []).slice(-100);
  for (const check of checks) {
    const from = prior.get(check.id);
    if (from !== undefined && from !== check.status) events.push({ at: snapshot.collectedAt, id: check.id, from, to: check.status });
  }
  const points = (previous?.history ?? []).filter((point) => Date.parse(point.at) < Date.parse(snapshot.collectedAt) && Date.parse(snapshot.collectedAt) - Date.parse(point.at) <= 3600000);
  const history = [...points, { at: snapshot.collectedAt, cpu: snapshot.cpu.usedPercent, memory: snapshot.memory?.usedPercent ?? null }].slice(-180);
  return { ...snapshot, checks, events: events.slice(-100), history };
}
