import { openSync, closeSync, opendirSync, fstatSync, lstatSync, readFileSync, constants } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { setTimeout as pause } from 'node:timers/promises';

const rowLimit = 100;
const depthLimit = 64;
// Linux O_PATH lets us hold a directory without requiring read access to its parent.
const openDirectory = (path) => openSync(path, 0o10000000 | constants.O_DIRECTORY | constants.O_NOFOLLOW);
const fdPath = (fd) => `/proc/self/fd/${fd}`;
const mountId = (fd) => {
  const id = /^mnt_id:\s+(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
  if (!id) throw new Error('Unable to identify directory mount');
  return id;
};
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino;
const compareRows = (a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name);

function openRoot(path, expected, root, expectedRoot) {
  let fd = openDirectory('/'), logical = '/', configuredMount;
  function checkConfiguredRoot() {
    if (logical !== root) return;
    if (!sameInode(expectedRoot, fstatSync(fd, { bigint:true }))) throw new Error('Configured path changed');
    configuredMount = mountId(fd);
  }
  try {
    checkConfiguredRoot();
    for (const part of path.split('/').filter(Boolean)) {
      const next = openDirectory(join(fdPath(fd), part));
      closeSync(fd);
      fd = next;
      logical = join(logical, part);
      checkConfiguredRoot();
    }
    if (configuredMount && configuredMount !== mountId(fd)) throw new Error('Scan mount changed');
    if (expected && !sameInode(expected, fstatSync(fd, { bigint:true }))) throw new Error('Scan path changed');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Keep only the largest finished rows. The active row gets a progress slot if needed.
function keepRow(rows, row) {
  if (rows.length === rowLimit && compareRows(row, rows.at(-1)) >= 0) return;
  let first = 0, last = rows.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (compareRows(row, rows[middle]) < 0) last = middle;
    else first = middle + 1;
  }
  rows.splice(first, 0, row);
  if (rows.length > rowLimit) rows.pop();
}

function* walkFolders({ path, expected, root:configuredRoot, expectedRoot, mounts = [], limits = {} }, progress, isCancelled) {
  const { maxEntries = Infinity, maxMs = Infinity } = limits;
  const started = performance.now(), rows = [], links = new Set(), directories = new Set();
  const excluded = new Set(mounts.filter((mount) => mount !== path));
  const counts = { entries:0, unreadable:0, symlinks:0, mounts:0, duplicateLinks:0 };
  let reason, lastProgress = started, selfBytes = 0, bytes = 0, apparentBytes = 0;
  let rowCount = 0, active, device, rootMount, depthSkipped = false;

  function snapshot(status) {
    const visibleRows = rows.slice();
    if (active) {
      if (visibleRows.length === rowLimit) visibleRows.pop();
      keepRow(visibleRows, active);
    }
    return {
      status, reason, elapsedMs:Math.round(performance.now() - started), ...counts,
      selfBytes, bytes:bytes + selfBytes, apparentBytes, rowCount,
      omittedRows:rowCount - visibleRows.length, rows:visibleRows.map((row) => ({ ...row })),
    };
  }

  function canVisit() {
    const now = performance.now();
    if (isCancelled()) reason = 'cancelled';
    else if (counts.entries >= maxEntries) reason = 'entry-limit';
    else if (now - started >= maxMs) reason = 'time-limit';
    if (!reason && now - lastProgress >= 500) {
      progress(snapshot('running'));
      lastProgress = now;
    }
    return !reason;
  }

  function unreadable(row) {
    counts.unreadable++;
    if (row) row.unreadable++;
  }

  function account(info, row) {
    if (info.isSymbolicLink()) counts.symlinks++;
    if (!info.isDirectory() && info.nlink > 1n) {
      if (links.has(info.ino)) { counts.duplicateLinks++; return; }
      links.add(info.ino);
    }
    const allocated = Number(info.blocks) * 512;
    const apparent = info.isFile() ? Number(info.size) : 0;
    row.bytes += allocated;
    row.apparentBytes += apparent;
    bytes += allocated;
    apparentBytes += apparent;
  }

  function* visit(fd, logicalPath, entry, row, depth) {
    const child = join(fdPath(fd), entry.name), logicalChild = join(logicalPath, entry.name);
    let childFd;
    counts.entries++;
    row.entries++;
    try {
      if (excluded.has(logicalChild)) {
        counts.mounts++;
        if (depth === 0) row.skipped = 'mount';
        return;
      }
      const info = lstatSync(child, { bigint:true });
      if (depth === 0) row.kind = info.isDirectory() ? 'directory' : info.isSymbolicLink() ? 'symlink' : 'file';
      if (info.dev !== device) {
        counts.mounts++;
        if (depth === 0) row.skipped = 'mount';
        return;
      }
      if (!info.isDirectory()) {
        account(info, row);
        return;
      }
      childFd = openDirectory(child);
      if (!sameInode(info, fstatSync(childFd, { bigint:true }))) { unreadable(row); return; }
      if (mountId(childFd) !== rootMount) {
        counts.mounts++;
        if (depth === 0) row.skipped = 'mount';
        return;
      }
      if (directories.has(info.ino)) { unreadable(row); return; }
      directories.add(info.ino);
      account(info, row);
      if (depth >= depthLimit) {
        depthSkipped = true;
        row.depthLimited = true;
        return;
      }
      yield;
      yield* descend(childFd, logicalChild, row, depth + 1);
    } catch {
      unreadable(row);
    } finally {
      if (childFd !== undefined) closeSync(childFd);
    }
  }

  function* descend(fd, logicalPath, row, depth) {
    let directory;
    try {
      directory = opendirSync(fdPath(fd));
      let entry;
      while ((entry = directory.readSync())) {
        if (!canVisit()) break;
        if (depth === 0) {
          rowCount++;
          active = {
            name:entry.name, kind:entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file',
            bytes:0, apparentBytes:0, entries:0, unreadable:0, status:'running', complete:false,
          };
        }
        const current = row ?? active;
        yield* visit(fd, logicalPath, entry, current, depth);
        if (depth === 0) {
          current.status = current.skipped ? 'skipped' : current.unreadable ? 'unreadable' :
            reason || current.depthLimited ? 'partial' : 'complete';
          current.complete = current.status === 'complete';
          keepRow(rows, current);
          active = undefined;
        }
        yield;
        if (reason) break;
      }
    } catch {
      unreadable(row);
    } finally {
      directory?.closeSync();
    }
  }

  let root;
  try {
    if (canVisit()) {
      root = openRoot(path, expected, configuredRoot, expectedRoot);
      const info = fstatSync(root, { bigint:true });
      device = info.dev;
      rootMount = mountId(root);
      selfBytes = Number(info.blocks) * 512;
      directories.add(info.ino);
      yield* descend(root, path, undefined, 0);
    }
  } catch {
    unreadable();
  } finally {
    if (root !== undefined) closeSync(root);
  }
  if (isCancelled()) reason = 'cancelled';
  reason ??= counts.unreadable ? 'unreadable' : depthSkipped ? 'depth-limit' : undefined;
  return snapshot(reason ? 'partial' : 'complete');
}

// Synchronous entry point for direct callers. Production drains the same traversal in slices.
export function scanFolders(options, progress = () => {}) {
  const walk = walkFolders(options, progress, () => false);
  let step;
  do { step = walk.next(); } while (!step.done);
  return step.value;
}

if (parentPort && workerData) {
  try {
    const cancel = new Int32Array(workerData.cancel);
    const walk = walkFolders(workerData,
      (result) => parentPort.postMessage({ event:'progress', result }),
      () => Atomics.load(cancel, 0) !== 0);
    let step, nextPause = performance.now() + 30;
    while (!(step = walk.next()).done) {
      if (performance.now() >= nextPause) {
        await pause(15);
        nextPause = performance.now() + 30;
      }
    }
    parentPort.postMessage({ event:'result', result:step.value });
  } catch {
    parentPort.postMessage({ event:'error' });
  }
}
