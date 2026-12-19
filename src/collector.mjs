import { setTimeout } from 'node:timers/promises';
import { acquireCollector, readState, writeState } from './state.mjs';
import { cpuTimes, sample, withTransitions } from './monitor.mjs';
import { effectiveConfig } from './settings.mjs';
import { scanProcesses } from './processes.mjs';

export async function collect(config, { once = false, signal } = {}) {
  const release = await acquireCollector(config);
  try {
    let previous = (await readState(config)).snapshot;
    let previousCpu = cpuTimes();
    let previousProcesses = (await scanProcesses()).byPid;
    // A real interval is needed for CPU usage, including --once.
    await setTimeout(200, undefined, { signal });
    while (!signal?.aborted) {
      const effective = await effectiveConfig(config);
      const { snapshot, currentCpu, processCache } = await sample(effective.config, previousCpu, previousProcesses);
      snapshot.settingsRevision = effective.revision;
      for (const target of snapshot.targets) {
        const settings = effective.config.targets.find((entry) => entry.id === target.id);
        target.warning = (settings.cpuPercent !== undefined && target.cpuPercent !== null && target.cpuPercent >= settings.cpuPercent) ||
          (settings.memoryMiB !== undefined && target.memoryBytes >= settings.memoryMiB * 1024 ** 2);
      }
      previous = withTransitions(snapshot, previous, effective.config.thresholds);
      await writeState(config, previous);
      previousCpu = currentCpu;
      previousProcesses = processCache;
      if (once) return previous;
      const next = performance.now() + effective.config.intervalSeconds * 1000;
      while (performance.now() < next) {
        await setTimeout(Math.min(1000, Math.max(1, next - performance.now())), undefined, { signal });
        if ((await effectiveConfig(config)).revision !== effective.revision) break;
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  } finally { await release(); }
}
