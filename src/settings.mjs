import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseConfig } from './config.mjs';
import { writeJson } from './state.mjs';

export const settingKeys = ['intervalSeconds', 'staleAfterSeconds', 'diskPaths', 'targets', 'thresholds'];
export const settingsView = (config) => Object.fromEntries(settingKeys.map((key) => [key, config[key]]));

export async function effectiveConfig(base) {
  let stored;
  try { stored = JSON.parse(await readFile(join(base.stateDir, 'settings.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { config: base, revision: 0 }; throw new Error('Saved monitor settings are unreadable'); }
  if (stored?.schemaVersion !== 1 || !Number.isSafeInteger(stored.revision) || stored.revision < 1 || !stored.settings || typeof stored.settings !== 'object' ||
      Array.isArray(stored.settings) || Object.keys(stored.settings).some((key) => !settingKeys.includes(key))) throw new Error('Invalid saved monitor settings');
  return { config: parseConfig({ stateDir: base.stateDir, ...stored.settings }, base.baseDir), revision: stored.revision };
}

export async function saveSettings(base, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['revision', 'settings'].includes(key)) ||
      !body.settings || Array.isArray(body.settings) || typeof body.settings !== 'object' ||
      Object.keys(body.settings).some((key) => !settingKeys.includes(key)) || settingKeys.some((key) => !(key in body.settings))) {
    throw Object.assign(new Error('A complete settings object and revision are required'), { status: 400 });
  }
  const current = await effectiveConfig(base);
  if (body.revision !== current.revision) throw Object.assign(new Error('Settings changed in another window. Reload settings and try again.'), { status: 409 });
  let config;
  try { config = parseConfig({ ...body.settings, stateDir: base.stateDir }, base.baseDir); }
  catch (error) { throw Object.assign(error, { status: 400 }); }
  const revision = current.revision + 1;
  await writeJson(base, 'settings.json', { schemaVersion: 1, revision, settings: settingsView(config) });
  return { revision, settings: settingsView(config) };
}
