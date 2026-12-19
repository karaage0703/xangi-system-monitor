import { readFile, realpath, statfs } from 'node:fs/promises';

const decode = (value) => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
export function parseMounts(text) {
  return text.trim().split('\n').flatMap((line) => {
    const [left, right] = line.split(' - ');
    if (!right) return [];
    const before = left.split(' '), after = right.split(' ');
    return [{ mountPoint: decode(before[4]), device: decode(after[1]), filesystem: after[0], readOnly: before[5].split(',').includes('ro') }];
  });
}

export async function diskDetails(path, mounts) {
  try {
    const [disk, actualPath] = await Promise.all([statfs(path), realpath(path)]);
    const mount = mounts.filter((entry) => entry.mountPoint === '/' || actualPath === entry.mountPoint || actualPath.startsWith(`${entry.mountPoint}/`)).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
    const totalBytes = disk.blocks * disk.bsize, freeBytes = disk.bfree * disk.bsize, availableBytes = disk.bavail * disk.bsize;
    if (!(totalBytes > 0)) throw new Error('No disk capacity');
    return { path, ...mount, totalBytes, usedBytes: totalBytes - freeBytes, freeBytes, availableBytes,
      reservedBytes: Math.max(0, freeBytes - availableBytes), usedPercent: Math.round((1 - availableBytes / totalBytes) * 1000) / 10,
      inodeTotal: disk.files, inodeFree: disk.ffree, status: 'ok' };
  } catch { return { path, status: 'unknown' }; }
}

export async function collectDisks(paths) {
  let mounts = [];
  try { mounts = parseMounts(await readFile('/proc/self/mountinfo', 'utf8')); } catch { /* Capacity can still be collected. */ }
  return Promise.all(paths.map((path) => diskDetails(path, mounts)));
}
