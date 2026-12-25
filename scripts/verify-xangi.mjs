// Compatibility smoke against an already built xangi checkout; uses only disposable state.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { createServer } from 'node:http';

if (!process.argv[2]) throw new Error('Usage: npm run test:xangi -- /path/to/built/xangi');
const root = resolve(process.argv[2]);
const dir = await mkdtemp(join(tmpdir(), 'system-monitor-xangi-'));
const id = 'xangi-system-monitor';
const capability = 'system-monitor.read';
let runtime, proxy, browser;
const children = [];
async function stop(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child,'exit'); child.kill(signal); await exited;
}
async function poll(fn) {
  for (let i = 0; i < 200; i++) { const result = await fn(); if (result) return result; await setTimeout(40); }
  throw new Error('Compatibility smoke timed out');
}
function target() {
  const child = spawn(process.execPath, ['-e','setInterval(()=>{},1000)'], { stdio:'ignore' }); children.push(child); return child;
}
function collector() {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.mjs',import.meta.url)), 'collect'], { env:process.env, stdio:['ignore','ignore','pipe'] });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk)); children.push(child); return child;
}
try {
  Object.assign(process.env, {
    XANGI_EXTENSIONS_FILE:join(dir,'extensions.json'), DATA_DIR:join(dir,'xangi-data'), WORKSPACE_PATH:dir,
    XANGI_SYSTEM_MONITOR_CONFIG:join(dir,'config.json'), XANGI_EVENTS_ENABLED:'false', XANGI_INSTANCE_ID:'monitor-smoke',
  });
  await writeFile(join(dir,'config.json'), JSON.stringify({ intervalSeconds:1, staleAfterSeconds:2, targets:[{ id:'smoke-process', pidFile:'target.pid' }] }));
  runtime = await import(pathToFileURL(join(root,'dist/extensions.js')));
  const { executeExtensionRequest } = await import(pathToFileURL(join(root,'dist/extension-request.js')));
  const linked = await runtime.linkExtension(fileURLToPath(new URL('../xangi-extension.json',import.meta.url)), { configPath:process.env.XANGI_EXTENSIONS_FILE });
  const state = async () => JSON.parse(await executeExtensionRequest({ id, capability, path:'/api/status' }));
  const initial = await runtime.runExtensionAction(linked,'start',{ workspace:dir });
  assert.equal(initial.ready,true); assert.equal(initial.healthy,true);
  assert.equal((await state()).status,'missing');
  console.log('PASS real xangi manifest parser, managed executable, readiness, authenticated API, missing collector');
  let processTarget = target(); await writeFile(join(dir,'target.pid'),String(processTarget.pid));
  let collecting = collector();
  await poll(async () => (await state()).status === 'fresh');
  assert.equal((await state()).snapshot.targets[0].status,'running');
  assert.equal(typeof (await state()).snapshot.memory.usedPercent,'number');
  await stop(processTarget);
  await poll(async () => (await state()).snapshot.targets[0].status === 'stopped');
  processTarget = target(); await writeFile(join(dir,'target.pid'),String(processTarget.pid));
  await poll(async () => (await state()).snapshot.targets[0].status === 'running');
  assert.equal((await state()).snapshot.events.filter((e) => e.id === 'process:smoke-process').length,2);
  console.log('PASS actual host metrics, disposable process stop/recovery, exactly two transition records');
  await runtime.runExtensionAction(linked,'stop');
  await assert.rejects(state());
  assert.equal(collecting.exitCode,null);
  await runtime.runExtensionAction(linked,'start',{ workspace:dir });
  assert.equal((await state()).status,'fresh');
  await stop(collecting);
  await poll(async () => (await state()).status === 'stale');
  assert.equal(JSON.parse(await executeExtensionRequest({ id, capability, path:'/api/health' })).ready,true);
  collecting = collector(); await poll(async () => (await state()).status === 'fresh');
  console.log('PASS independent collector across xangi extension stop/start, stale detection and recovery');

  if (process.env.MONITOR_PLAYWRIGHT_MODULE) {
    const { chromium } = await import(pathToFileURL(resolve(process.env.MONITOR_PLAYWRIGHT_MODULE)));
    const { proxyExtensionRequest } = await import(pathToFileURL(join(root,'dist/extension-web-proxy.js')));
    const resolveTarget = async () => runtime.resolveExtensionCapability(id,capability);
    // Mirrors xangi's HTML base insertion, then uses its actual service proxy implementation.
    proxy = createServer(async (req,res) => {
      if (req.url === `/api/extensions/${id}/ui`) {
        const html = await executeExtensionRequest({ id, capability, path:'/' });
        res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8', 'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'self'" });
        res.end(html.replace('<head>','<head><base href="./service/">')); return;
      }
      if (await proxyExtensionRequest(req,res,resolveTarget)) return;
      res.writeHead(404); res.end();
    });
    proxy.listen(0,'127.0.0.1'); await once(proxy,'listening');
    const evidence = resolve(process.env.MONITOR_EVIDENCE_DIR ?? join(dir,'screenshots')); await mkdir(evidence,{ recursive:true });
    browser = await chromium.launch({ headless:true, ...(process.env.MONITOR_CHROMIUM_EXECUTABLE ? { executablePath:process.env.MONITOR_CHROMIUM_EXECUTABLE } : {}) });
    const folderFixture=join(dir,'folder-fixture');await mkdir(join(folderFixture,'large'),{recursive:true});await writeFile(join(folderFixture,'large','payload'),Buffer.alloc(32768));await writeFile(join(folderFixture,'small'),'test');
    for (const [name,width,height] of [['desktop',1280,900],['mobile',390,844]]) {
      const currentConfig=JSON.parse(await executeExtensionRequest({id,capability,path:'/api/config'}));
      await executeExtensionRequest({id,capability,path:'/api/config',method:'PUT','body-json':JSON.stringify({revision:currentConfig.revision,settings:{...currentConfig.settings,diskPaths:[folderFixture]}})});
      await poll(async()=>(await state()).snapshot.disks[0].path===folderFixture);
      const context = await browser.newContext({ viewport:{ width,height } });
      const page = await context.newPage();
      await page.emulateMedia({colorScheme:'light'});
      const errors = []; page.on('pageerror',(error) => errors.push(error.message));
      let scanStarts=0;page.on('request',(request)=>{if(request.method()==='POST'&&request.url().endsWith('/api/disk-scan'))scanStarts++;});
      await page.goto(`http://127.0.0.1:${proxy.address().port}/api/extensions/${id}/ui`);
      await page.getByText('収集は継続中。監視項目は正常です。',{ exact:true }).waitFor();
      assert.equal(await page.locator('#disk-details').evaluate((node)=>node.open),false);
      assert.equal(await page.locator('body').evaluate((node)=>getComputedStyle(node).backgroundColor),'rgb(247, 246, 243)');
      assert.equal(await page.locator('#theme').inputValue(),'system');
      assert.equal(await page.evaluate(()=>localStorage.getItem('xangi-theme')),null);
      await page.locator('#theme').selectOption('dark');assert.equal(await page.locator('body').evaluate((node)=>getComputedStyle(node).backgroundColor),'rgb(32, 32, 32)');
      assert.equal(await page.locator('#theme').evaluate((node)=>getComputedStyle(node).colorScheme),'dark');
      await page.locator('#theme').selectOption('system');await page.emulateMedia({colorScheme:'dark'});
      await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
      await page.emulateMedia({colorScheme:'light'});await page.waitForFunction(()=>document.documentElement.dataset.theme==='light');
      await page.locator('#theme').selectOption('light');await page.reload();await page.getByText('収集は継続中。監視項目は正常です。',{exact:true}).waitFor();
      assert.equal(await page.locator('#theme').inputValue(),'light');assert.equal(scanStarts,0);
      const statusRoute = '**/service/api/status';
      await page.route(statusRoute, async (route) => {
        const response = await route.fetch();
        const state = await response.json();
        state.snapshot.targets.push(
          { id:'stopped-worker', label:'Stopped worker', status:'stopped', processes:[] },
          { id:'unknown-worker', label:'Unknown worker', status:'unknown', processes:[] },
        );
        state.snapshot.checks.push(
          { id:'process:stopped-worker', status:'warning' },
          { id:'process:unknown-worker', status:'unknown' },
        );
        await route.fulfill({ response, json:state });
      });
      await page.getByRole('button',{name:'更新',exact:true}).click();
      await page.getByText('収集は継続中。2項目が要確認または不明です。',{exact:true}).waitFor();
      const warningList = page.locator('#check-warnings');
      await warningList.locator('li').filter({hasText:'Stopped worker'}).getByText('停止',{exact:true}).waitFor();
      await warningList.locator('li').filter({hasText:'Unknown worker'}).getByText('不明',{exact:true}).waitFor();
      await page.screenshot({path:join(evidence,`${name}-warnings.png`)});
      await page.unroute(statusRoute);
      await page.getByRole('button',{name:'更新',exact:true}).click();
      await warningList.waitFor({state:'hidden'});

      const peer=await page.context().newPage();await peer.goto(`http://127.0.0.1:${proxy.address().port}/api/extensions/${id}/ui`);
      await peer.evaluate(()=>localStorage.setItem('xangi-theme','dark'));await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
      await peer.evaluate(()=>localStorage.setItem('xangi-theme','light'));await page.waitForFunction(()=>document.documentElement.dataset.theme==='light');await peer.close();
      await page.locator('#disk-details > summary').click();assert.equal(scanStarts,0);
      await page.locator('.folder-location input').fill('/tmp');
      await page.getByRole('button',{name:'フォルダ別に集計',exact:true}).click();
      await page.getByText('監視パスの範囲外は走査できません。',{exact:true}).waitFor();
      await page.locator('.folder-location input').fill(folderFixture);
      await page.getByRole('button',{name:'フォルダ別に集計',exact:true}).click();
      await page.locator('.folder-explorer [role=status]').filter({hasText:'集計完了'}).waitFor();
      await page.getByRole('button',{name:'large の内訳を開く',exact:true}).click();
      await page.locator('.folder-explorer [role=status]').filter({hasText:'集計完了'}).waitFor();await page.locator('.folder-row').getByText('payload',{exact:true}).waitFor();
      await page.getByRole('button',{name:'ひとつ上へ',exact:true}).click();await page.locator('.folder-explorer [role=status]').filter({hasText:'集計完了'}).waitFor();
      await page.getByText(/確認済み .*ディスク全体の使用済み/).waitFor();
      const largeRow = page.locator('.folder-row').filter({has:page.getByRole('button',{name:'large の内訳を開く',exact:true})});
      await largeRow.getByText('フォルダ / 完了',{exact:true}).waitFor();
      await largeRow.getByText(/全体の使用済みの/).waitFor();
      await page.locator('.folder-explorer').screenshot({path:join(evidence,`${name}-folders.png`)});
      if (process.getuid?.() !== 0) {
        const blocked = join(folderFixture,'blocked');
        await mkdir(blocked);
        await chmod(blocked,0);
        try {
          await page.getByRole('button',{name:'フォルダ別に集計',exact:true}).click();
          await page.locator('.folder-explorer [role=status]').filter({hasText:'読み取り不可の項目あり'}).waitFor();
          const blockedRow = page.locator('.folder-row').filter({has:page.getByRole('button',{name:'blocked の内訳を開く',exact:true})});
          await blockedRow.getByText('フォルダ / 読み取り不可あり（1件）',{exact:true}).waitFor();
          await blockedRow.getByText('確認済みファイルサイズ 0 B',{exact:true}).waitFor();
          await largeRow.getByText('フォルダ / 完了',{exact:true}).waitFor();
          await page.locator('.folder-explorer').screenshot({path:join(evidence,`${name}-partial.png`)});
        } finally {
          await chmod(blocked,0o700);
          await rm(blocked,{recursive:true});
        }
      }

      const scanRoute = /\/service\/api\/disk-scan(?:\?.*)?$/;
      const scanStatus = page.locator('.folder-explorer [role=status]');
      const running = {
        id:'delayed-poll', root:folderFixture, path:folderFixture, status:'running',
        entries:3, bytes:12288, selfBytes:4096, unreadable:0,
        rows:[
          { name:'finished', kind:'directory', bytes:4096, apparentBytes:0, status:'complete', complete:true },
          { name:'working', kind:'directory', bytes:4096, apparentBytes:0, status:'running', complete:false },
        ],
      };
      const oldPoll = Promise.withResolvers();
      await page.route(scanRoute, async (route) => {
        const method = route.request().method();
        if (method === 'DELETE') {
          const [finished, working] = running.rows;
          await route.fulfill({ json:{ ...running,status:'partial',reason:'cancelled',finishedAt:Date.now(),
            rows:[finished, { ...working,status:'partial' }],
          } });
        } else {
          if (method === 'GET') await oldPoll.promise;
          await route.fulfill({ json:running });
        }
      });
      try {
        const polling = page.waitForRequest((req) => req.method() === 'GET' && scanRoute.test(req.url()));
        await page.getByRole('button',{name:'フォルダ別に集計',exact:true}).click();
        await page.getByText('フォルダ / 走査継続中',{exact:true}).waitFor();
        await page.getByText('フォルダ / 完了',{exact:true}).waitFor();
        await polling;
        await page.getByRole('button',{name:'集計を中止',exact:true}).click();
        await scanStatus.filter({hasText:'集計を中止 /'}).waitFor();
        const lateResponse = page.waitForResponse((res) => res.request().method() === 'GET' && scanRoute.test(res.url()));
        oldPoll.resolve();
        await (await lateResponse).finished();
        const staleState = await page.evaluate(async () => {
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          return document.querySelector('.folder-explorer [role=status]').textContent;
        });
        assert.match(staleState,/集計を中止/);
        await page.getByText('フォルダ / 未完了',{exact:true}).waitFor();
      } finally {
        oldPoll.resolve();
        await page.unroute(scanRoute);
      }
      await page.getByRole('button',{name:'フォルダ別に集計',exact:true}).click();await page.locator('#disk-details > summary').click();
      assert.equal(await page.locator('#disk-details').evaluate((node)=>node.open),false);
      await page.waitForTimeout(100);await page.locator('#disk-details > summary').click();
      await page.getByRole('button',{ name:'更新', exact:true }).click();
      await page.waitForFunction(() => !document.getElementById('refresh').disabled);
      assert.equal(await page.getByRole('img',{name:'CPU使用率の推移'}).isVisible(),true);
      assert.equal(await page.getByText('総容量',{exact:true}).isVisible(),true);
      await page.locator('#process-search').fill(String(processTarget.pid));
      await page.locator('#process-sort').selectOption('memory');
      const processRow=page.locator('#process-list .process-row').filter({has:page.getByText(`PID ${processTarget.pid} /`,{exact:false})});
      await processRow.locator('.process-link').click();
      await page.locator('#process-dialog').waitFor({state:'visible'});
      assert.equal(await page.getByText('スレッド数',{exact:true}).isVisible(),true);
      await page.getByRole('button',{name:'このプロセスを監視',exact:true}).click();
      await page.locator('#target-dialog').waitFor({state:'visible'});
      const customId=`browser-${name}`;
      assert.equal(await page.locator('#target-alert-stop').isChecked(), false);
      await page.locator('#target-id').fill(customId);
      await page.locator('#target-label').fill(`${name} custom worker`);
      await page.locator('#target-memory').fill('1');
      await page.locator('#target-form button[type=submit]').click();
      await page.locator('#target-dialog').waitFor({state:'hidden'});
      await poll(async()=>(await state()).snapshot.targets.some((target)=>target.id===customId&&target.warning));
      await page.getByRole('button',{name:'更新',exact:true}).click();
      const watched=page.locator(`#targets .target-row[data-id="${customId}"]`);
      await watched.getByText('負荷警告',{exact:true}).waitFor();
      await watched.getByRole('button',{name:'編集',exact:true}).click();
      await page.locator('#target-dialog').waitFor({state:'visible'});
      await page.screenshot({path:join(evidence,`${name}-target-editor.png`)});
      await page.locator('#target-label').fill(`${name} edited worker`);
      await page.locator('#target-enabled').uncheck();
      await page.locator('#target-form button[type=submit]').click();
      await page.locator('#target-dialog').waitFor({state:'hidden'});
      await poll(async()=>(await state()).snapshot.targets.some((target)=>target.id===customId&&target.status==='disabled'));
      await page.reload();
      await page.getByText(`${name} edited worker`,{exact:true}).waitFor();
      await page.getByRole('button',{name:'監視設定',exact:true}).click();
      await page.locator('#settings-dialog').waitFor({state:'visible'});
      await page.screenshot({path:join(evidence,`${name}-settings-editor.png`)});
      await page.locator('#disk-paths').fill('/\n/tmp');
      await page.locator('#settings-form button[type=submit]').click();
      await page.locator('#settings-dialog').waitFor({state:'hidden'});
      await poll(async()=>(await state()).snapshot.disks.length===2);
      await page.getByRole('button',{name:'更新',exact:true}).click();
      await page.locator('#process-search').fill('not-a-real-process-unique-query');
      await page.getByText('一致するプロセスはありません。',{exact:true}).waitFor();
      await page.locator('#process-search').fill('');
      await page.getByRole('button',{name:'監視対象を追加',exact:true}).click();
      assert.equal(await page.locator('#target-alert-stop').isChecked(), false);
      await page.locator('#target-alert-stop').check();
      await page.locator('#target-id').fill(`name-${name}`);
      await page.locator('#target-label').fill('名前で追跡');
      await page.locator('#target-kind').selectOption('processName');
      await page.locator('#target-value').fill('node');
      await page.locator('#target-form button[type=submit]').click();
      await page.locator('#target-dialog').waitFor({state:'hidden'});
      await poll(async()=>(await state()).snapshot.targets.some((target)=>target.id===`name-${name}`&&target.alertOnStop===true&&target.count>0));
      await page.getByRole('button',{name:'更新',exact:true}).click();
      await page.screenshot({path:join(evidence,`${name}-customized.png`),fullPage:true});
      page.once('dialog',(dialog)=>dialog.accept());
      await page.locator(`#targets .target-row[data-id="${customId}"]`).getByRole('button',{name:'削除',exact:true}).click();
      await poll(async()=>!(await state()).snapshot.targets.some((target)=>target.id===customId));
      page.once('dialog',(dialog)=>dialog.accept());
      await page.getByRole('button',{name:'更新',exact:true}).click();
      await page.locator(`#targets .target-row[data-id="name-${name}"]`).getByRole('button',{name:'削除',exact:true}).click();
      await poll(async()=>!(await state()).snapshot.targets.some((target)=>target.id===`name-${name}`));
      // Restore one disk for the baseline health checks below.
      await page.getByRole('button',{name:'監視設定',exact:true}).click();
      await page.locator('#disk-paths').fill('/');
      await page.locator('#settings-form button[type=submit]').click();
      await page.locator('#settings-dialog').waitFor({state:'hidden'});
      await poll(async()=>(await state()).snapshot.disks.length===1);
      await page.getByRole('button',{name:'更新',exact:true}).click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
      await page.keyboard.press('Tab');
      await page.screenshot({ path:join(evidence,`${name}-fresh.png`), fullPage:true });
      await stop(collecting); await poll(async () => (await state()).status === 'stale');
      await page.getByRole('button',{ name:'更新', exact:true }).click();
      await page.getByText('監視情報の更新が途絶えています。以下は過去の値です。',{ exact:true }).waitFor();
      await page.screenshot({ path:join(evidence,`${name}-stale.png`), fullPage:true });
      collecting = collector(); await poll(async () => (await state()).status === 'fresh');
      await page.getByRole('button',{ name:'更新', exact:true }).click();
      await page.getByText('収集は継続中。監視項目は正常です。',{ exact:true }).waitFor();
      await page.route('**/service/api/status', (route) => route.abort());
      await page.getByRole('button',{ name:'更新', exact:true }).click();
      await page.getByText('状態を取得できません。接続と拡張の稼働を確認して、更新してください。',{ exact:true }).waitFor();
      assert.equal(await page.locator('#readings').isVisible(),false);
      await page.unroute('**/service/api/status');
      await page.getByRole('button',{ name:'更新', exact:true }).click();
      await page.getByText('収集は継続中。監視項目は正常です。',{ exact:true }).waitFor();
      assert.deepEqual(errors,[]); await context.close();
      console.log(`PASS ${name}: light/dark preference, default-collapsed disk detail, folder scan/drill-down/back/close, cancellation despite a late poll, row states and warning list, graphs, process add/edit/persist/remove, disk settings, stale/recovery, no overflow or JS errors`);
    }
  }
} finally {
  if (browser) await browser.close();
  if (proxy) { proxy.closeAllConnections(); await new Promise((done) => proxy.close(done)); }
  if (runtime) await runtime.stopManagedExtensions();
  for (const child of children) await stop(child);
  await rm(dir,{ recursive:true,force:true });
}
