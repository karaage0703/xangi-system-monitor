const byId = (id) => document.getElementById(id);
const labels = { ok:'正常', warning:'要確認', unknown:'不明', running:'稼働', stopped:'停止', missing:'PIDファイルなし', disabled:'監視無効', paused:'一時停止' };
const percent = (value) => typeof value === 'number' ? `${value.toFixed(1)} %` : '計測待ち';
const bytes = (value) => typeof value !== 'number' ? '取得不可' : value < 1024 ** 3 ? `${(value / 1024 ** 2).toFixed(1)} MiB` : `${(value / 1024 ** 3).toFixed(1)} GiB`;
const duration = (seconds) => typeof seconds !== 'number' ? '—' : seconds >= 86400 ? `${Math.floor(seconds / 86400)}日 ${Math.floor(seconds / 3600 % 24)}時間` : seconds >= 3600 ? `${Math.floor(seconds / 3600)}時間 ${Math.floor(seconds / 60 % 60)}分` : `${Math.floor(seconds / 60)}分 ${Math.floor(seconds % 60)}秒`;
const el = (tag, text, className) => { const element = document.createElement(tag); if (text !== undefined) element.textContent = text; if (className) element.className = className; return element; };
const button = (text, action, className) => { const result = el('button', text, className); result.type = 'button'; result.addEventListener('click', action); return result; };
const fact = (label, value) => { const row = el('div', undefined, 'fact'); row.append(el('dt', label), el('dd', value)); return row; };
let config, latest, busy = false, saving = false, editingId, editingPin, selectedProcess, shownProcesses = 25;
async function api(path, options = {}) {
  const response = await fetch(new URL(`api/${path}`, document.baseURI), { cache:'no-store', signal:AbortSignal.timeout(10000), ...options });
  const data = await response.json();
  if (!response.ok) {
    if (path.startsWith('disk-scan')) throw Object.assign(new Error(data.error ?? 'フォルダの集計に失敗しました。'), { status:response.status });
    const message = response.status === 409 ? '別の画面で設定が変更されました。一度閉じて開き直し、変更を確認してください。' : response.status === 400 ? '設定が不正です。対象の指定方法、数値の範囲、更新停止時間が収集間隔の2倍以上か確認してください。' : '設定の取得・保存に失敗しました。接続と拡張の状態を確認してください。';
    throw new Error(message);
  }
  return data;
}
async function loadConfig() { config = await api('config'); return config; }
async function save(settings, errorId, form) {
  if (saving) return false;
  saving = true; const submit = form.querySelector('[type="submit"]'); if (submit) submit.disabled = true; byId(errorId).textContent = '';
  try {
    config = await api('config', { method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ revision:config.revision, settings }) });
    byId('action-notice').textContent = '設定を保存しました。収集への反映を待っています。'; refresh(); return true;
  } catch (error) { byId(errorId).textContent = error.message; return false; }
  finally { saving = false; if (submit) submit.disabled = false; }
}
function chart(id, points, key) {
  const svg = byId(id), ns = 'http://www.w3.org/2000/svg'; svg.replaceChildren();
  const make = (tag, attrs) => { const element = document.createElementNS(ns, tag); for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value); return element; };
  for (const [y, value] of [[10,100],[50,50],[90,0]]) {
    svg.append(make('path', { d:`M 4 ${y} H 276`, class:'grid' }));
    const label = make('text', { x:318, y:y+4, 'text-anchor':'end' });
    label.textContent = value + '%';
    svg.append(label);
  }
  if (!points.length) return;
  const start = Date.parse(points[0].at), end = Date.parse(points.at(-1).at);
  const gap = (config?.settings.intervalSeconds ?? 5) * 2500;
  let segment = [];
  function drawSegment() {
    if (!segment.length) return;
    const last = segment.at(-1);
    const d = 'M' + segment.map(p => [p.x,p.y].join(',')).join(' L');
    if (segment.length > 1) {
      svg.append(make('path', { d:d + ` V90 H${segment[0].x} Z`, class:'area' }), make('path', { d }));
    }
    svg.append(make('circle', { cx:last.x, cy:last.y, r:3.5 }));
    segment = [];
  }
  for (const point of points) {
    const value = point[key], at = Date.parse(point.at);
    if (!Number.isFinite(value) || at - segment.at(-1)?.at > gap) drawSegment();
    if (!Number.isFinite(value)) continue;
    const x = end > start ? 4 + (at-start)/(end-start)*272 : 276;
    segment.push({ x:x.toFixed(1), y:(90-value*.8).toFixed(1), at });
  }
  drawSegment();
}
function renderDisks(disks) {
  if (byId('disks').contains(document.activeElement) || [...folderViews.values()].some((view)=>view.job?.status==='running' || view.busy)) return;
  byId('disks').replaceChildren(...disks.map((disk) => {
    const panel = el('article', undefined, 'disk-panel'), heading = el('div', undefined, 'disk-heading');
    heading.append(el('strong', disk.path), el('span', disk.status === 'ok' ? `${percent(disk.usedPercent)} 使用＋予約` : '取得不可', 'badge')); panel.append(heading);
    if (disk.status !== 'ok') { panel.append(el('p', 'パスの存在・アクセス権を確認してください。', 'muted')); return panel; }
    const bar = el('div', undefined, 'capacity-bar'); bar.setAttribute('role','img'); bar.setAttribute('aria-label', `使用済み ${bytes(disk.usedBytes)}、予約 ${bytes(disk.reservedBytes)}、利用可能 ${bytes(disk.availableBytes)}`);
    const used = el('span', undefined, 'used'), reserved = el('span', undefined, 'reserved'); used.style.width = `${disk.usedBytes / disk.totalBytes * 100}%`; reserved.style.width = `${disk.reservedBytes / disk.totalBytes * 100}%`; bar.append(used, reserved);
    const facts = el('dl', undefined, 'disk-facts'); facts.append(fact('総容量', bytes(disk.totalBytes)), fact('使用済み', bytes(disk.usedBytes)), fact('利用可能', bytes(disk.availableBytes)), fact('予約領域', bytes(disk.reservedBytes)));
    const meta = el('div', undefined, 'disk-meta'); meta.append(el('p', `${disk.device ?? 'デバイス不明'} / ${disk.filesystem ?? '形式不明'}`, 'muted'), el('p', `マウント: ${disk.mountPoint ?? '不明'} / ${disk.readOnly ? '読み取り専用' : '読み書き可能'}`, 'muted'), el('p', `inode: ${disk.inodeTotal ? `${(disk.inodeTotal - disk.inodeFree).toLocaleString()} / ${disk.inodeTotal.toLocaleString()} 使用` : '取得不可'}`, 'muted'));
    panel.append(bar, facts, meta, folderControls(disk)); return panel;
  }));
}
function renderTargets(targets, checks) {
  const states = new Map(checks.map(check => [check.id, check.status]));
  if (byId('targets').contains(document.activeElement)) return;
  const opened = new Set([...byId('targets').querySelectorAll('details[open]')].map((item) => item.dataset.id));
  const elements = targets.flatMap((target) => {
    const row = el('div', undefined, 'target-row'), name = el('div'); row.dataset.id = target.id;
    name.append(el('strong', target.label ?? target.id), el('small', `${target.id}${target.count !== undefined ? ` / ${target.count}プロセス` : ''}`));
    if (target.status !== 'disabled') name.append(el('small', target.alertOnStop === false ? '停止時は表示のみ' : '停止時に警告'));
    const state = states.get('process:' + target.id);
    const tone = state === 'warning' ? 'warning' : state === 'ok' ? '' : 'unknown';
    const status = el('span', target.status === 'running' && target.warning ? '負荷警告' : labels[target.status] ?? target.status, 'badge ' + tone);
    const memory = el('div', `${percent(target.cpuPercent)} / ${bytes(target.memoryBytes)}`, 'target-memory'); memory.append(el('small', 'CPU / メモリ'));
    const actions = el('div', undefined, 'row-actions'); actions.append(button('編集', () => openTarget(target.id)), button('削除', () => removeTarget(target.id), 'danger')); row.append(name, status, memory, actions);
    const details = el('details', undefined, 'target-details'); details.dataset.id = target.id; details.open = opened.has(target.id); details.append(el('summary', 'プロセスの詳細'));
    if (target.reason === 'pid-reused') details.append(el('p', 'PIDが別のプロセスへ再利用されました。対象を選び直してください。', 'muted'));
    for (const process of target.processes ?? []) details.append(el('p', `${process.name} / PID ${process.pid} / ${percent(process.cpuPercent)} / ${bytes(process.memoryBytes)} / ${process.threads} threads / 稼働 ${duration(process.uptimeSeconds)}`, 'muted'));
    if (target.detailsTruncated) details.append(el('p', `詳細は先頭8件を表示（ほか${target.detailsTruncated}件）。CPU・メモリは一致した全プロセスの合計です。`, 'muted'));
    if (!target.processes?.length) details.append(el('p', '現在取得できるプロセス情報はありません。', 'muted')); return [row, details];
  });
  byId('targets').replaceChildren(...(elements.length ? elements : [el('p', '監視対象は未設定です。下の一覧から追加できます。', 'empty')]));
}
function showProcess(process) {
  selectedProcess = process; byId('process-dialog-title').textContent = process.name;
  byId('process-details').replaceChildren(...[['PID',process.pid],['親PID',process.ppid],['UID',process.uid],['状態',process.state],['CPU',percent(process.cpuPercent)],['メモリ',bytes(process.memoryBytes)],['スレッド数',process.threads],['稼働時間',duration(process.uptimeSeconds)],['nice値',process.nice]].map(([label,value]) => fact(label,String(value))));
  byId('process-dialog').showModal();
}
function renderProcesses() {
  if (byId('process-list').contains(document.activeElement)) return;
  const overview = latest?.snapshot?.processOverview;
  if (!overview) { byId('process-list').replaceChildren(el('p', 'プロセス一覧は次の収集を待っています。', 'empty')); return; }
  const query = byId('process-search').value.toLocaleLowerCase(), sort = byId('process-sort').value;
  const processes = overview.processes.filter((process) => `${process.name} ${process.pid} ${process.uid}`.toLocaleLowerCase().includes(query)).sort((a,b) => sort === 'name' ? a.name.localeCompare(b.name) : sort === 'pid' ? a.pid-b.pid : sort === 'memory' ? b.memoryBytes-a.memoryBytes : (b.cpuPercent ?? -1)-(a.cpuPercent ?? -1));
  byId('process-summary').textContent = `全${overview.total}件 / 取得${overview.sampled}件${overview.unreadable ? ` / 読取不可${overview.unreadable}件` : ''}${overview.truncated ? ` / 上位${overview.processes.length}件を表示対象` : ''} / 検索一致${processes.length}件`;
  const head = el('div', undefined, 'process-row column-label'); for (const label of ['名前 / PID','CPU','メモリ','UID','稼働時間','操作']) head.append(el('span',label, ['UID','稼働時間'].includes(label) ? 'optional' : undefined));
  const rows = processes.slice(0,shownProcesses).map((process) => {
    const row = el('div', undefined, 'process-row'), name = button('',() => showProcess(process),'process-link'); name.append(el('strong',process.name),el('small',`PID ${process.pid} / ${process.state}`));
    const actions = el('div',undefined,'row-actions'), add = button('監視へ追加',() => openTarget(undefined,process)); add.setAttribute('aria-label',`${process.name} PID ${process.pid} を監視に追加`); actions.append(add);
    row.append(name,el('span',percent(process.cpuPercent)),el('span',bytes(process.memoryBytes)),el('span',String(process.uid),'optional'),el('span',duration(process.uptimeSeconds),'optional'),actions); return row;
  });
  byId('process-list').replaceChildren(head,...(rows.length ? rows : [el('p','一致するプロセスはありません。','empty')])); byId('more-processes').hidden = processes.length <= shownProcesses;
}
function renderCheckWarnings(checks, targets) {
  const snapshot = latest?.snapshot;
  const settings = config && config.revision === snapshot?.settingsRevision ? config.settings : null;
  const list = byId('check-warnings');
  const byTarget = new Map(targets.map((target) => [target.id, target]));
  list.replaceChildren(...checks.map((check) => {
    let name = check.id, detail;
    if (check.id === 'cpu') name = 'CPU';
    else if (check.id === 'memory') name = 'メモリ';
    else if (check.id.startsWith('disk:')) name = `ディスク ${check.id.slice(5)}`;
    else if (check.id.startsWith('process:')) {
      const id = check.id.slice(8), target = byTarget.get(id);
      name = target?.label ?? id;
      if (target?.reason === 'pid-reused') detail = 'PIDが再利用されました';
      else if (target?.reason === 'dead-process') detail = 'ゾンビまたは終了処理中';
      else if (target?.status === 'running' && target.warning) {
        const limits = settings?.targets?.find(item => item.id === id);
        const causes = [];
        if (target.cpuPercent >= limits?.cpuPercent) causes.push(`CPU ${percent(target.cpuPercent)}（警告値 ${limits.cpuPercent}%）`);
        if (target.memoryBytes >= limits?.memoryMiB * 1024 ** 2) causes.push(`メモリ ${bytes(target.memoryBytes)}（警告値 ${limits.memoryMiB} MiB）`);
        detail = causes.join('、') || '負荷警告';
      }
      else detail = labels[target?.status];
    }
    const kind = check.id.split(':')[0];
    if (['cpu','memory','disk'].includes(kind)) {
      const resource = kind === 'disk' ? snapshot.disks.find(d => d.path === check.id.slice(5)) : snapshot[kind];
      const limit = settings?.thresholds?.[kind + 'Percent'];
      detail = check.status === 'warning'
        ? percent(resource?.usedPercent) + (limit != null ? `（警告値 ${limit}%）` : '（警告値以上）')
        : { cpu:'計測待ち', memory:'メモリ情報を取得できません', disk:'監視パスとアクセス権を確認してください' }[kind];
    }
    const state = labels[check.status] ?? check.status;
    const row = el('li');
    row.append(el('span', state, 'badge warning'), el('strong', name));
    if (detail && detail !== state) row.append(el('span', detail));
    return row;
  }));
  list.hidden = checks.length === 0;
}

async function refresh() {
  if (busy) return; busy = true; byId('refresh').disabled = true;
  try {
    latest = await api('status'); const s = latest.snapshot, checks = s?.checks.filter((check) => check.status !== 'ok') ?? [], warnings = checks.length;
    renderCheckWarnings(checks, s?.targets ?? []);
    const notices = { missing:'収集データがありません。独立コレクターを起動してください。', invalid:'収集データを読めません。コレクターと保存先を確認してください。', stale:'監視情報の更新が途絶えています。以下は過去の値です。', fresh:warnings ? `収集は継続中。${warnings}項目が要確認または不明です。` : '収集は継続中。監視項目は正常です。' };
    byId('notice').textContent = notices[latest.status] ?? '監視状態が不明です。'; byId('notice').dataset.warning = String(latest.status !== 'fresh' || warnings > 0);
    const firstDisplay = byId('readings').hidden && s;
    byId('sections').hidden = byId('readings').hidden = !s; byId('readings').dataset.stale = String(latest.status !== 'fresh');
    byId('timestamp').textContent = s ? `最終収集 ${new Date(s.collectedAt).toLocaleString('ja-JP')} / ${latest.ageSeconds}秒前` : '最終収集: —'; if (!s) return;
    if (config && s.settingsRevision === config.revision && byId('action-notice').textContent.includes('反映を待って')) byId('action-notice').textContent = '設定を保存し、収集へ反映しました。';
    byId('host').textContent = `${s.host.hostname} / ${s.host.platform} / 稼働 ${duration(s.host.uptimeSeconds)}`;
    byId('cpu-value').textContent = percent(s.cpu.usedPercent); byId('cpu-detail').textContent = `${s.cpu.logicalCores}コア · 負荷平均 ${s.cpu.loadAverage?.map((v) => v.toFixed(2)).join(' / ') ?? '—'}`;
    byId('memory-value').textContent = percent(s.memory?.usedPercent); byId('memory-detail').textContent = s.memory ? `${bytes(s.memory.usedBytes)} 使用 / ${bytes(s.memory.totalBytes)} 総量` : '取得不可';
    const history = s.history ?? []; chart('cpu-chart',history,'cpu'); chart('memory-chart',history,'memory'); byId('history-range').textContent = history.length > 1 ? `${duration((Date.parse(history.at(-1).at)-Date.parse(history[0].at))/1000)} / ${history.length}測定` : '推移を収集中';
    const disk = s.disks[0]; byId('primary-disk').textContent = disk?.path ?? ''; byId('disk-value').textContent = disk?.status === 'ok' ? percent(disk.usedPercent) : '取得不可'; byId('disk-detail').textContent = disk?.status === 'ok' ? `空き ${bytes(disk.availableBytes)} / 総量 ${bytes(disk.totalBytes)}` : '監視パスを確認してください';
    const validDisk = disk?.status === 'ok'; byId('disk-ring').style.setProperty('--used',`${validDisk ? disk.usedBytes/disk.totalBytes*100 : 0}%`); byId('disk-ring').style.setProperty('--unavailable',`${validDisk ? disk.usedPercent : 0}%`);
    byId('disk-ring').setAttribute('aria-label',validDisk?`使用済み ${bytes(disk.usedBytes)}、予約 ${bytes(disk.reservedBytes)}、利用可能 ${bytes(disk.availableBytes)}`:'ディスク情報を取得できません');
    byId('disk-used').textContent = bytes(disk?.usedBytes);
    byId('disk-reserved').textContent = bytes(disk?.reservedBytes);
    byId('disk-free').textContent = bytes(disk?.availableBytes);
    byId('disk-ring').hidden = !validDisk;
    document.querySelector('.legend').hidden = !validDisk;
    renderDisks(s.disks); renderTargets(s.targets, s.checks); renderProcesses();
    byId('events').replaceChildren(...(s.events.length ? [...s.events].reverse().map((event) => el('li',`${new Date(event.at).toLocaleString('ja-JP')} / ${event.id}: ${labels[event.from] ?? event.from} → ${labels[event.to] ?? event.to}`)) : [el('li','状態変化はまだありません。')]));
    if (firstDisplay && sectionLinks.some(a => a.hash === location.hash)) {
      if (location.hash === '#disk-details') byId('disk-details').open = true;
      byId(location.hash.slice(1)).scrollIntoView();
    }
    if (firstDisplay) highlightSection();
  } catch { renderCheckWarnings([], []); byId('notice').textContent = '状態を取得できません。接続と拡張の稼働を確認して、更新してください。'; byId('notice').dataset.warning='true'; byId('sections').hidden=byId('readings').hidden=true; byId('timestamp').textContent='最終収集: 取得できません'; }
  finally { busy=false; byId('refresh').disabled=false; }
}
function targetKindHelp() {
  const kind = byId('target-kind').value; byId('target-value-label').textContent = {pid:'PID',pidFile:'PIDファイルのパス',processName:'プロセス名'}[kind]; byId('target-value').type = kind === 'pid' ? 'number' : 'text';
  if (kind === 'pid') { byId('target-value').min='1';byId('target-value').max='2147483647';byId('target-value').step='1'; }
  byId('target-help').textContent = { pid:'一覧から追加したPIDは開始時刻も照合し、PIDの再利用を検知します。サービスの再起動を追う場合は名前かPIDファイルを選んでください。',pidFile:'サーバー上の通常ファイルを指定してください。',processName:'Linuxの短いプロセス名に完全一致するプロセスをまとめて監視します。' }[kind];
}
async function openTarget(id, process) {
  try {
    await loadConfig(); editingId=id;
    const target = id ? config.settings.targets.find((entry) => entry.id === id) : process ? { id:`proc-${process.pid}`,label:process.name,pid:process.pid,startedTicks:process.startedTicks } : { id:'',label:'',pid:'' };
    if (!target) throw new Error('対象が変更されています。更新してください。');
    editingPin=target.startedTicks; byId('target-form').reset(); byId('target-error').textContent=''; byId('target-dialog-title').textContent=id?'監視対象を編集':'監視対象を追加'; byId('target-id').value=target.id; byId('target-id').readOnly=Boolean(id); byId('target-label').value=target.label ?? target.id;
    byId('target-kind').value=target.pidFile!==undefined?'pidFile':target.processName!==undefined?'processName':'pid'; targetKindHelp(); byId('target-value').value=target.pidFile ?? target.processName ?? target.pid; byId('target-cpu').value=target.cpuPercent ?? ''; byId('target-memory').value=target.memoryMiB ?? ''; byId('target-enabled').checked=target.enabled!==false;
    byId('target-alert-stop').checked = id ? target.alertOnStop !== false : false; byId('target-dialog').showModal();
  } catch(error){byId('action-notice').textContent=error.message;}
}
byId('target-kind').addEventListener('change',()=>{editingPin=undefined;byId('target-value').value='';targetKindHelp();}); byId('target-value').addEventListener('input',()=>{editingPin=undefined;});
byId('target-form').addEventListener('submit',async(event)=>{
  event.preventDefault(); const form=event.currentTarget, kind=byId('target-kind').value;
  const target={id:byId('target-id').value,label:byId('target-label').value.trim(),[kind]:kind==='pid'?Number(byId('target-value').value):byId('target-value').value.trim(),enabled:byId('target-enabled').checked};
  target.alertOnStop = byId('target-alert-stop').checked;
  if(editingPin&&kind==='pid')target.startedTicks=editingPin;
  if(byId('target-cpu').value!=='')target.cpuPercent=Number(byId('target-cpu').value); if(byId('target-memory').value!=='')target.memoryMiB=Number(byId('target-memory').value);
  const targets=[...config.settings.targets], index=targets.findIndex((entry)=>entry.id===(editingId??target.id));
  if(!editingId&&index!==-1){byId('target-error').textContent='同じ識別IDが登録されています。別のIDを指定してください。';return;}
  if(index>=0)targets[index]=target;else targets.push(target); if(await save({...config.settings,targets},'target-error',form))byId('target-dialog').close();
});
async function removeTarget(id){
  if(!confirm(`監視対象「${id}」を削除しますか？実際のプロセスは停止しません。`))return;
  try { await loadConfig(); config=await api('config',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:config.revision,settings:{...config.settings,targets:config.settings.targets.filter((target)=>target.id!==id)}})}); byId('action-notice').textContent='設定を保存しました。収集への反映を待っています。'; refresh(); }catch(error){byId('action-notice').textContent=error.message;}
}
async function openSettings(){try{await loadConfig();const s=config.settings;byId('settings-error').textContent='';byId('interval').value=s.intervalSeconds;byId('stale-after').value=s.staleAfterSeconds;byId('disk-paths').value=s.diskPaths.join('\n');for(const key of ['cpu','memory','disk'])byId(`${key}-threshold`).value=s.thresholds[`${key}Percent`];byId('settings-dialog').showModal();}catch(error){byId('action-notice').textContent=error.message;}}
byId('settings-form').addEventListener('submit',async(event)=>{event.preventDefault();const form=event.currentTarget,settings={...config.settings,intervalSeconds:Number(byId('interval').value),staleAfterSeconds:Number(byId('stale-after').value),diskPaths:byId('disk-paths').value.split('\n').map((value)=>value.trim()).filter(Boolean),thresholds:Object.fromEntries(['cpu','memory','disk'].map((key)=>[`${key}Percent`,Number(byId(`${key}-threshold`).value)]))};if(await save(settings,'settings-error',form))byId('settings-dialog').close();});
byId('settings').addEventListener('click',openSettings);byId('disk-settings').addEventListener('click',openSettings);byId('add-target').addEventListener('click',()=>openTarget());byId('refresh').addEventListener('click',refresh);byId('watch-process').addEventListener('click',()=>{byId('process-dialog').close();openTarget(undefined,selectedProcess);});
byId('process-search').addEventListener('input',()=>{shownProcesses=25;renderProcesses();});byId('process-sort').addEventListener('change',()=>{shownProcesses=25;renderProcesses();});byId('more-processes').addEventListener('click',()=>{shownProcesses+=25;renderProcesses();});for(const close of document.querySelectorAll('[data-close]'))close.addEventListener('click',()=>byId(close.dataset.close).close());
const sectionLinks = [...byId('sections').querySelectorAll('a')];
function highlightSection() {
  const bottom = byId('sections').getBoundingClientRect().bottom + 24;
  const active = sectionLinks.findLast(link => byId(link.hash.slice(1)).getBoundingClientRect().top <= bottom);
  for (const link of sectionLinks) {
    if (link === active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('scroll', highlightSection, { passive:true });
window.addEventListener('resize', highlightSection);
document.querySelector('a[href="#disk-details"]').addEventListener('click', () => {
  byId('disk-details').open = true;
});
initFolderUI();loadConfig().catch(()=>{}).finally(refresh);setInterval(()=>{if(!document.hidden)refresh();},5000);
