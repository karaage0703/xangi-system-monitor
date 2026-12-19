const folderViews=new Map();
const folderError=(error)=>error instanceof TypeError||error.name==='TimeoutError'?'集計結果を取得できません。接続を確認して再集計してください。':error.message;
const folderBytes=(value)=>typeof value!=='number'?'取得不可':value<1024?`${value} B`:value<1024**2?`${(value/1024).toFixed(1)} KiB`:bytes(value);
function initFolderUI(){
  const media=matchMedia('(prefers-color-scheme: dark)');
  function preference(){try{const shared=localStorage.getItem('xangi-theme');if(['light','dark','system'].includes(shared))return shared;const legacy=localStorage.getItem('system-monitor-theme');return ['light','dark'].includes(legacy)?legacy:'system';}catch{return 'system';}}
  let currentTheme=preference();
  function applyTheme(){const selected=currentTheme;byId('theme').value=selected;const resolved=selected==='dark'||selected==='system'&&media.matches?'dark':'light';document.documentElement.dataset.theme=resolved;document.documentElement.style.colorScheme=resolved;}
  applyTheme();
  document.querySelector('.back').hidden=!location.pathname.startsWith('/api/extensions/')||window.self!==window.top;
  byId('theme').addEventListener('change',()=>{const selected=byId('theme').value;currentTheme=selected;try{localStorage.setItem('xangi-theme',selected);localStorage.removeItem('system-monitor-theme');}catch{/* Preference stays in this document when storage is unavailable. */}applyTheme();});
  media.addEventListener('change',applyTheme);
  window.addEventListener('storage',event=>{if(event.key==='xangi-theme'||event.key===null){currentTheme=preference();applyTheme();}});
  byId('disk-details').addEventListener('toggle',()=>{
    for (const view of folderViews.values()) {
      if (byId('disk-details').open) scheduleFolderPoll(view);
      else if (view.job?.status === 'running') void cancelFolderScan(view);
    }
  });
}
function folderControls(disk){
  const root = disk.path;
  const previous = folderViews.get(root);
  if (previous) {
    if (previous.diskUsedBytes !== disk.usedBytes) {
      previous.diskUsedBytes = disk.usedBytes;
      renderFolderScan(previous);
    }
    return previous.element;
  }
  const element=el('div',undefined,'folder-explorer'),view={root,element,diskUsedBytes:disk.usedBytes,busy:false};folderViews.set(root,view);
  view.controls=el('div',undefined,'folder-actions');view.start=button('フォルダ別に集計',()=>startFolderScan(view,view.pathInput.value.trim()),'quiet');
  view.up=button('ひとつ上へ',()=>{const path=view.job.path.replace(/\/[^/]+\/?$/,'')||'/';void startFolderScan(view,path);},'quiet');view.up.hidden=true;
  view.cancel=button('集計を中止',()=>cancelFolderScan(view),'quiet');view.cancel.hidden=true;view.controls.append(view.start,view.up,view.cancel);
  view.path=el('p',root,'folder-path');view.notice=el('p','必要な時だけ集計します。ファイル内容は読みません。','muted');view.notice.setAttribute('role','status');
  const location=el('label','集計するフォルダ（監視パス内）','folder-location');view.pathInput=el('input');view.pathInput.type='text';view.pathInput.value=root;view.pathInput.maxLength=4096;location.append(view.pathInput);
  view.pathInput.addEventListener('keydown',(event)=>{if(event.key==='Enter'){event.preventDefault();void startFolderScan(view,view.pathInput.value.trim());}});
  view.results=el('div');element.append(location,view.controls,view.path,view.notice,view.results);return element;
}
function diskShare(allocated, used) {
  const ratio = allocated / used * 100;
  return ratio > 0 && ratio < 0.1 ? '0.1 %未満' : percent(ratio);
}

function renderFolderScan(view) {
  const job = view.job;
  const running = job?.status === 'running';
  const locked = running || view.busy || view.cancelling;
  view.start.disabled = view.up.disabled = view.pathInput.disabled = Boolean(locked);
  view.cancel.hidden = !running;
  view.cancel.disabled = Boolean(view.cancelling);
  view.up.hidden = !job || job.path === job.root;
  if (!job) return;

  const reasons = {
    'time-limit':'時間上限で終了', 'entry-limit':'件数上限で終了', 'depth-limit':'深い階層に未集計あり',
    cancelled:'集計を中止', unreadable:'読み取り不可の項目あり', expired:'集計結果の参照期限切れ',
    'worker-error':'集計を完了できませんでした', 'worker-exit':'集計を完了できませんでした',
  };
  const status = view.cancelling ? '集計を中止しています…' : running ? '走査継続中' :
    job.status === 'complete' ? '集計完了' : reasons[job.reason] ?? '一部のみ集計';
  view.path.textContent = job.path;
  view.notice.textContent = `${status} / 確認済み ${job.entries.toLocaleString()}項目 / ${folderBytes(job.bytes)}${job.unreadable ? ` / 読み取り不可 ${job.unreadable}件` : ''}`;
  if (job.finishedAt) view.notice.textContent += ` / ${new Date(job.finishedAt).toLocaleTimeString('ja-JP')}終了`;

  const fragment = document.createDocumentFragment();
  const used = view.diskUsedBytes;
  const hasComparison = Number.isFinite(used) && used > 0;
  if (hasComparison) {
    fragment.append(el('p', `確認済み ${folderBytes(job.bytes)} / ディスク全体の使用済み ${folderBytes(used)}（${diskShare(job.bytes, used)}）`));
    fragment.append(el('p', 'バーはディスク全体の使用済みに対する割合です。未集計の容量は推計しません。', 'muted'));
  } else {
    fragment.append(el('p', 'ディスク全体との割合は取得できません。', 'muted'));
  }

  for (const row of job.rows) {
    const container = el('div', undefined, 'folder-row'), name = el('div', undefined, 'folder-name');
    const rowStatus = row.status ?? (row.skipped ? 'skipped' : row.complete ? 'complete' : running ? 'running' : 'partial');
    if (row.kind === 'directory' && !row.skipped) {
      const open = button(row.name, () => startFolderScan(view, `${job.path.replace(/\/$/, '')}/${row.name}`), 'folder-open');
      open.disabled = Boolean(locked);
      open.setAttribute('aria-label', `${row.name} の内訳を開く`);
      name.append(open);
    } else name.append(el('strong', row.name));
    const state = {
      skipped:'別マウント（対象外）', running:'走査継続中', unreadable:'読み取り不可あり',
      partial:row.depthLimited ? '深い階層に未集計あり' : '未完了', complete:'完了',
    }[rowStatus];
    const kind = row.kind === 'directory' ? 'フォルダ' : row.kind === 'symlink' ? 'リンク先は対象外' : 'ファイル';
    const readFailures = row.unreadable ? `（${rowStatus === 'unreadable' ? '' : '読み取り不可 '}${row.unreadable}件）` : '';
    name.append(el('span', row.skipped ? state : `${kind} / ${state}${readFailures}`, 'muted'));
    const size = el('div', undefined, 'folder-size');
    container.append(name, size);
    if (!row.skipped && (rowStatus !== 'unreadable' || row.bytes > 0)) {
      size.textContent = `${rowStatus === 'complete' ? '' : '確認済み '}${folderBytes(row.bytes)}`;
      size.append(el('span', `${rowStatus === 'complete' ? 'ファイルサイズ' : '確認済みファイルサイズ'} ${folderBytes(row.apparentBytes)}`, 'muted'));
      if (hasComparison) {
        size.append(el('span', `全体の使用済みの ${diskShare(row.bytes, used)}`, 'muted'));
        const track = el('div', undefined, 'folder-bar'), fill = el('span');
        fill.style.width = `${Math.min(100, row.bytes / used * 100)}%`;
        track.setAttribute('aria-hidden', 'true');
        track.append(fill);
        container.append(track);
      }
    } else {
      size.textContent = row.skipped ? '—' : '取得不可';
    }
    fragment.append(container);
  }
  if (!job.rows.length) fragment.append(el('p', running ? '内訳を集計中…' : '取得できた内訳はありません。', 'muted'));
  fragment.append(el('p', `この階層自身の管理領域 ${folderBytes(job.selfBytes)}。自動再集計はしません。`, 'muted'));
  fragment.append(el('p', `表示 ${job.rows.length} / ${job.rowCount ?? job.rows.length}項目（完了後は使用量順、上位100件）。リンク先 ${job.symlinks ?? 0}件・別マウント ${job.mounts ?? 0}件はたどりません。${job.duplicateLinks ? `ハードリンク ${job.duplicateLinks}件は重複除外。` : ''}`, 'muted'));
  view.results.replaceChildren(fragment);
}

function stopFolderPoll(view) {
  clearTimeout(view.poll?.timer);
  view.poll = undefined;
}

function scheduleFolderPoll(view) {
  if (view.poll || view.cancelling || view.job?.status !== 'running' || !byId('disk-details').open) return;
  const poll = { id:view.job.id };
  view.poll = poll;
  poll.timer = setTimeout(async () => {
    try {
      const job = await api(`disk-scan?id=${encodeURIComponent(poll.id)}`);
      if (view.poll !== poll) return;
      view.job = job;
      renderFolderScan(view);
    } catch (error) {
      if (view.poll !== poll) return;
      if (error.status === 404) expireFolderScan(view);
      else view.notice.textContent = '集計結果を取得できません。接続を再試行しています。';
    } finally {
      if (view.poll === poll) {
        view.poll = undefined;
        scheduleFolderPoll(view);
      }
    }
  }, 1000);
}

function expireFolderScan(view) {
  const rows = view.job.rows.map((row) => row.status === 'running' ? { ...row, status:'partial' } : row);
  view.job = { ...view.job, status:'partial', reason:'expired', rows };
  renderFolderScan(view);
}

async function startFolderScan(view, path) {
  if (view.busy || view.cancelling || view.job?.status === 'running') return;
  view.busy = true;
  renderFolderScan(view);
  view.notice.textContent = '集計を開始しています…';
  let failure;
  try {
    view.job = await api('disk-scan', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ root:view.root, path }) });
    view.pathInput.value = view.job.path;
    if (!byId('disk-details').open && view.job.status === 'running') await cancelFolderScan(view);
  } catch (error) {
    failure = error;
  } finally {
    view.busy = false;
    renderFolderScan(view);
    if (failure) view.notice.textContent = folderError(failure);
    scheduleFolderPoll(view);
  }
}

async function cancelFolderScan(view) {
  if (view.cancelling || view.job?.status !== 'running') return;
  stopFolderPoll(view);
  view.cancelling = true;
  renderFolderScan(view);
  let failure;
  try {
    view.job = await api(`disk-scan?id=${encodeURIComponent(view.job.id)}`, { method:'DELETE' });
  } catch (error) {
    if (error.status === 404) expireFolderScan(view);
    else failure = error;
  } finally {
    view.cancelling = false;
    renderFolderScan(view);
    if (failure) view.notice.textContent = '中止結果を確認できません。集計状態を再取得します。';
    scheduleFolderPoll(view);
  }
}
