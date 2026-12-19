import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readState } from './state.mjs';
import { effectiveConfig, saveSettings, settingsView } from './settings.mjs';
import { cleanupService } from './cleanup.mjs';
import { FolderScans } from './folder-scans.mjs';

const digest = (value) => createHash('sha256').update(value).digest();
const htmlFile = new URL('../public/index.html', import.meta.url);
export async function startServer(config, token, { folderLimits, workspace, cleanupEnv } = {}) {
  if (typeof token !== 'string' || token.length < 24) throw new Error('Missing extension authentication token');
  const [html, css, js, folders] = await Promise.all([
    readFile(htmlFile, 'utf8'), readFile(new URL('../public/styles.css', import.meta.url), 'utf8'), readFile(new URL('../public/app.js', import.meta.url), 'utf8'), readFile(new URL('../public/folders.js',import.meta.url),'utf8'),
  ]);
  const cleanup = cleanupService(workspace ?? process.cwd(), cleanupEnv);
  const cleanupJs = await readFile(new URL('../public/cleanup.js', import.meta.url),'utf8');
  const cleanupCss = await readFile(new URL('../public/cleanup.css', import.meta.url),'utf8');
  const analysisJs = await readFile(new URL('../public/analysis.js', import.meta.url),'utf8');
  const analysisCss = await readFile(new URL('../public/analysis.css', import.meta.url),'utf8');
  const page = html.replace('/* STYLES */', () => css+'\n'+cleanupCss+'\n'+analysisCss).replace('/* FOLDERS */',()=>folders).replace('/* SCRIPT */', () => js+'\n'+analysisJs+'\n'+cleanupJs);
  let mutations = Promise.resolve();
  const scans = new FolderScans(folderLimits);
  const server = createServer(async (req, res) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
    };
    if (typeof req.headers.authorization !== 'string' || !timingSafeEqual(digest(req.headers.authorization), digest(`Bearer ${token}`))) {
      send(401, { error: 'Unauthorized' }); return;
    }
    let path;
    try { path = new URL(req.url, 'http://localhost').pathname; }
    catch { send(400, { error: 'Invalid request URL' }); return; }
    try {
      if (path === '/api/cleanup') { await cleanup.handle(req, send); return; }
      if (path === '/api/disk-scan') {
        if (req.method === 'GET') { send(200, scans.view(new URL(req.url,'http://localhost').searchParams.get('id'))); return; }
        if (!['POST','DELETE'].includes(req.method)) { send(405,{error:'Method not allowed'});return; }
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) { send(403,{error:'外部サイトからの集計操作は拒否されました。'});return; }
        if (req.method === 'DELETE') { send(200,await scans.cancel(new URL(req.url,'http://localhost').searchParams.get('id')));return; }
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) { send(415,{error:'JSONで監視パスを指定してください。'});return; }
        const chunks=[];let size=0;
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
          size+=chunk.length;if(size>16384){req.resume();send(413,{error:'指定パスが長すぎます。'});return;}chunks.push(chunk);
        }
        let body;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{send(400,{error:'JSONの形式を確認してください。'});return;}
        send(202,await scans.start((await effectiveConfig(config)).config,body));return;
      }
      if (req.method === 'PUT' && path === '/api/config') {
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) { send(403, { error: 'Cross-origin settings change rejected' }); return; }
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) { send(415, { error: 'Expected application/json' }); return; }
        const chunks = []; let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > 512 * 1024) { req.resume(); send(413, { error: 'Settings too large' }); return; }
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { send(400, { error: 'Invalid JSON' }); return; }
        const saving = mutations.then(() => saveSettings(config, body));
        mutations = saving.catch(() => {});
        send(200, await saving); return;
      }
      if (req.method !== 'GET') { send(405, { error: 'Method not allowed' }); return; }
      const effective = await effectiveConfig(config);
      if (path === '/api/health') {
        const state = await readState(effective.config);
        // Extension availability and collector freshness are separate health signals.
        send(200, { ready: true, collectorStatus: state.status });
      } else if (path === '/api/status') send(200, await readState(effective.config));
      else if (path === '/api/config') send(200, { revision: effective.revision, settings: settingsView(effective.config) });
      else if (path === '/') send(200, page, 'text/html; charset=utf-8');
      else send(404, { error: 'Not found' });
    } catch (error) { send(error.status ?? 500, { error: error.status ? error.message : 'Unable to read or save monitor data' }); }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.timeout = 10000;
  server.maxHeadersCount = 32;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, close: async () => { await cleanup.close(); await scans.close();await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }); } };
}
