import { mkdir, readFile, rename, unlink, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:net';

function validSnapshot(value) {
  const percent = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
  const statuses = new Set(['ok', 'warning', 'unknown']);
  return value?.schemaVersion === 1 && typeof value.host?.hostname === 'string' && typeof value.host?.platform === 'string' &&
    value.cpu && (value.cpu.usedPercent === null || percent(value.cpu.usedPercent)) &&
    (value.memory === null || (value.memory && percent(value.memory.usedPercent))) &&
    Array.isArray(value.disks) && value.disks.length <= 16 && value.disks.every((disk) => disk && typeof disk.path === 'string' &&
      (disk.status === 'unknown' || (disk.status === 'ok' && percent(disk.usedPercent) && Number.isFinite(disk.availableBytes)))) &&
    Array.isArray(value.targets) && value.targets.length <= 64 && value.targets.every((target) => target && typeof target.id === 'string' && ['running', 'stopped', 'missing', 'unknown', 'disabled', 'paused'].includes(target.status)) &&
    Array.isArray(value.checks) && value.checks.every((check) => check && typeof check.id === 'string' && statuses.has(check.status)) &&
    Array.isArray(value.events) && value.events.length <= 100 && value.events.every((event) => event && typeof event.id === 'string' && Number.isFinite(Date.parse(event.at)) && statuses.has(event.from) && statuses.has(event.to)) &&
    (value.history === undefined || (Array.isArray(value.history) && value.history.length <= 180 && value.history.every((point) => point && Number.isFinite(Date.parse(point.at)) && (point.cpu === null || percent(point.cpu)) && (point.memory === null || percent(point.memory)))));
}

export async function readState(config, now = Date.now()) {
  let snapshot;
  try { snapshot = JSON.parse(await readFile(join(config.stateDir, 'snapshot.json'), 'utf8')); }
  catch (error) { return { status: error.code === 'ENOENT' ? 'missing' : 'invalid', ageSeconds: null, snapshot: null }; }
  const time = Date.parse(snapshot?.collectedAt);
  if (!validSnapshot(snapshot) || !Number.isFinite(time) || time > now + 1000) {
    return { status: 'invalid', ageSeconds: null, snapshot: null };
  }
  const ageSeconds = Math.max(0, Math.floor((now - time) / 1000));
  return { status: ageSeconds >= config.staleAfterSeconds ? 'stale' : 'fresh', ageSeconds, snapshot };
}

export async function writeState(config, snapshot) {
  return writeJson(config, 'snapshot.json', snapshot);
}

export async function writeJson(config, filename, value) {
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const temporary = join(config.stateDir, `.${filename}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(config.stateDir, filename));
  } finally { await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function acquireCollector(config) {
  if (process.platform !== 'linux') throw new Error('The collector currently supports Linux only');
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(await realpath(config.stateDir)).digest('hex');
  // Linux abstract socket: mutual exclusion only, no data, no stale PID/lock file after a crash.
  const lock = createServer((connection) => connection.destroy());
  await new Promise((resolve, reject) => {
    lock.once('error', reject);
    lock.listen(`\0xangi-system-monitor-${key}`, () => { lock.removeListener('error', reject); resolve(); });
  });
  return () => new Promise((resolve, reject) => lock.close((error) => error ? reject(error) : resolve()));
}
