import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

function number(value, fallback, min, max, name) {
  const result = value ?? fallback;
  if (typeof result !== 'number' || !Number.isFinite(result) || result < min || result > max) {
    throw new Error(`Invalid ${name}`);
  }
  return result;
}

function text(value) { return typeof value === 'string' && value.trim() && value.length <= 4096; }
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }

export function parseConfig(raw, baseDir) {
  if (!object(raw)) throw new Error('Configuration must be an object');
  const allowed = ['stateDir', 'intervalSeconds', 'staleAfterSeconds', 'diskPaths', 'targets', 'thresholds'];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) throw new Error('Unknown configuration field');
  const intervalSeconds = number(raw.intervalSeconds, 5, 1, 3600, 'intervalSeconds');
  const staleAfterSeconds = number(raw.staleAfterSeconds, Math.max(20, intervalSeconds * 3), intervalSeconds * 2, 86400, 'staleAfterSeconds');
  const paths = raw.diskPaths ?? ['/'];
  if (!Array.isArray(paths) || !paths.length || paths.length > 16 || !paths.every(text)) throw new Error('Invalid diskPaths');
  const targets = raw.targets ?? [];
  if (!Array.isArray(targets) || targets.length > 64) throw new Error('Invalid targets');
  const ids = new Set();
  const parsedTargets = targets.map((target) => {
    if (!object(target) || Object.keys(target).some((key) => !['id', 'label', 'pidFile', 'pid', 'processName', 'startedTicks', 'enabled', 'alertOnStop', 'cpuPercent', 'memoryMiB'].includes(key)) ||
        typeof target.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(target.id) || ids.has(target.id)) {
      throw new Error('Targets require a unique id');
    }
    if (['pidFile', 'pid', 'processName'].filter((key) => target[key] !== undefined).length !== 1) throw new Error('Choose one process selector');
    if (target.pidFile !== undefined && !text(target.pidFile)) throw new Error('Invalid PID file');
    if (target.pid !== undefined && (!Number.isInteger(target.pid) || target.pid < 1 || target.pid > 2147483647)) throw new Error('Invalid PID');
    if (target.processName !== undefined && (typeof target.processName !== 'string' || !target.processName.trim() || target.processName.length > 64 || /[\n\r\0]/.test(target.processName))) throw new Error('Invalid process name');
    if (target.label !== undefined && (typeof target.label !== 'string' || !target.label.trim() || target.label.length > 100)) throw new Error('Invalid target label');
    if (target.enabled !== undefined && typeof target.enabled !== 'boolean') throw new Error('Invalid enabled flag');
    if (target.alertOnStop !== undefined && typeof target.alertOnStop !== 'boolean') throw new Error('Invalid alertOnStop flag');
    if (target.startedTicks !== undefined && (target.pid === undefined || typeof target.startedTicks !== 'string' || !/^\d+$/.test(target.startedTicks))) throw new Error('Invalid process identity');
    ids.add(target.id);
    return { ...target, ...(target.pidFile === undefined ? {} : { pidFile: resolve(baseDir, target.pidFile) }),
      ...(target.cpuPercent === undefined ? {} : { cpuPercent: number(target.cpuPercent, 90, 1, 100000, 'target CPU threshold') }),
      ...(target.memoryMiB === undefined ? {} : { memoryMiB: number(target.memoryMiB, 1024, 1, 1e9, 'target memory threshold') }) };
  });
  const thresholds = raw.thresholds ?? {};
  if (!object(thresholds) || Object.keys(thresholds).some((key) => !['cpuPercent', 'memoryPercent', 'diskPercent'].includes(key))) {
    throw new Error('Invalid thresholds');
  }
  if (raw.stateDir !== undefined && !text(raw.stateDir)) throw new Error('Invalid stateDir');
  return {
    stateDir: resolve(baseDir, raw.stateDir ?? 'state'), baseDir: resolve(baseDir), intervalSeconds, staleAfterSeconds,
    diskPaths: [...new Set(paths.map((path) => resolve(baseDir, path)))], targets: parsedTargets,
    thresholds: Object.fromEntries(['cpuPercent', 'memoryPercent', 'diskPercent'].map((key) => [key, number(thresholds[key], 90, 1, 100, key)])),
  };
}

export function loadConfig(workspace, configPath = process.env.XANGI_SYSTEM_MONITOR_CONFIG) {
  if (configPath) {
    const path = resolve(configPath);
    return parseConfig(JSON.parse(readFileSync(path, 'utf8')), dirname(path));
  }
  return parseConfig({ stateDir: resolve(workspace, '.xangi/system-monitor') }, workspace);
}
