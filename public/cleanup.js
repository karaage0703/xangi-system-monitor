(() => {
  const root = byId('cleanup');
  if (!root) return;

  const heading = el('div', undefined, 'section-heading');
  const reload = button('再読込', () => load(), 'quiet');
  const notice = el('p');
  const body = el('div');
  let timer,
    tracking = false;
  notice.setAttribute('role', 'status');
  heading.append(el('h2', 'ディスク整理'), reload);
  root.append(heading, notice, body);

  const progress = el('div', undefined, 'disk-panel review-progress');
  const title = el('strong'),
    clock = el('span'),
    stamp = el('p', undefined, 'muted'),
    stages = el('ol'),
    failure = el('p', undefined, 'cleanup-warning');
  let currentId, tick, pending;
  const stop = button(
    '調査を中止',
    async () => {
      const cancel = currentId;
      if (!cancel || pending || !window.confirm('再調査を中止しますか？ 前回の候補は残ります。')) return;
      pending = cancel;
      stop.disabled = true;
      try {
        await api('cleanup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cancel }),
        });
      } catch {
        failure.textContent = '中止の受付を確認できません。最新の状況を確認してください。';
        failure.hidden = false;
      } finally {
        pending = null;
      }
    },
    'quiet',
  );
  const top = el('div', undefined, 'review-top');
  top.append(title, clock, stop);
  progress.append(top, stages, stamp, failure);
  progress.hidden = failure.hidden = true;
  root.insertBefore(progress, body);
  function duration(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(sec / 60) + '分' + String(sec % 60).padStart(2, '0') + '秒';
  }
  function renderProgress(job, running) {
    clearInterval(tick);
    progress.hidden = !job || !running;
    if (progress.hidden) {
      currentId = null;
      return;
    }
    if (currentId !== job.id) failure.hidden = true;
    currentId = job.id;
    stop.disabled = !!pending || job.state !== 'running';
    title.textContent =
      job.state === 'stopping'
        ? '中止処理中'
        : job.state === 'publishing'
          ? '一覧に反映中'
          : '調査中　' + (job.index + 1) + ' / ' + job.steps.length;
    const received = performance.now();
    function refresh() {
      const now = job.serverTime + performance.now() - received;
      clock.textContent = '経過 ' + duration(now - job.startedAt);
      stamp.textContent =
        '最終更新 ' +
        new Date(job.updatedAt).toLocaleTimeString('ja-JP', { hour12: false }) +
        ' ・ ' +
        (now - job.updatedAt >= 60000
          ? duration(now - job.updatedAt) + ' 更新なし。次の応答を待っています。'
          : '3秒ごとに確認中') +
        '（調査は最長15分）';
    }
    refresh();
    tick = setInterval(refresh, 1000);
    stages.replaceChildren(
      ...job.steps.map((name, i) => {
        const li = el(
          'li',
          undefined,
          i < job.index ? 'complete' : i === job.index ? 'active' : 'waiting',
        );
        if (i === job.index) li.setAttribute('aria-current', 'step');
        li.append(
          el('b', i < job.index ? '✓' : String(i + 1)),
          el('strong', name),
          el('small', job.notes[i] || (i === job.index ? '実行中' : '待機中')),
        );
        return li;
      }),
    );
  }
  const sum = (items) => items.reduce((total, item) => total + item.size, 0);
  const share = (size, total) => (total > 0 ? ((100 * size) / total).toFixed(2) + '%' : '—');

  // 長辺を容量比で分割し、小さな領域の名前も凡例で読めるようにする。
  function tile(groups, width, height) {
    if (groups.length === 1) {
      const cell = el('div', undefined, 'cleanup-cell');
      cell.style.backgroundColor = groups[0].color;
      cell.title = groups[0].label;
      return cell;
    }
    const box = el('div', undefined, 'cleanup-split');
    const horizontal = width >= height;
    if (!horizontal) box.style.flexDirection = 'column';
    const total = sum(groups);
    let n = 1,
      size = groups[0].size;
    while (size < total / 2 && n < groups.length - 1) size += groups[n++].size;
    for (const part of [groups.slice(0, n), groups.slice(n)]) {
      const ratio = sum(part) / total;
      const child = tile(part, horizontal ? width * ratio : width, horizontal ? height : height * ratio);
      child.style.flex = `${ratio} 1 0%`;
      box.append(child);
    }
    return box;
  }

  function overview({ date, groups, total, free, used, goal }) {
    const panel = el('div', undefined, 'disk-panel');
    const gap = Math.ceil((total * goal) / 100) - free;
    panel.append(
      el('h3', `整理案の作成時点　${date}`),
      el('div', `空き ${share(free, total)}`, 'metric-value'),
      el(
        'p',
        `${folderBytes(free)} / ${folderBytes(total)}　目標 ${goal}%${gap > 0 ? 'まであと ' + folderBytes(gap) : ' 達成'}`,
      ),
      el('h3', `使用済み ${folderBytes(used)} の内訳`, 'cleanup-title'),
    );
    const parts = groups
      .filter((g) => g.size > 0)
      .sort((a, b) => b.size - a.size)
      .map(({ name, size }, i) => ({
        size,
        color: `hsl(${210 + [0, 14, -16, 28, -30, 40][i % 6]} ${48 - (i % 3) * 8}% ${39 + (i % 4) * 10}%)`,
        label: `${name}　${folderBytes(size)}（${share(size, used)}）`,
      }));
    if (!parts.length) return panel;
    const grid = el('div', undefined, 'cleanup-grid');
    const map = tile(parts, 2, 1);
    map.classList.add('cleanup-map');
    map.setAttribute('aria-hidden', 'true');
    const legend = el('ul');
    for (const part of parts) {
      const row = el('li'),
        dot = el('span');
      dot.style.backgroundColor = part.color;
      row.append(dot, part.label);
      legend.append(row);
    }
    grid.append(map, legend);
    panel.append(grid);
    return panel;
  }

  function confirmRemoval(key, items) {
    const dialog = el('dialog'),
      title = el('h2', '選択した項目を削除しますか？');
    title.id = 'cleanup-confirm';
    dialog.setAttribute('aria-labelledby', title.id);
    const list = el('ul'),
      actions = el('div', undefined, 'dialog-actions');
    for (const item of items) list.append(el('li', `${item.name}　${folderBytes(item.size)}`));
    const cancel = button('キャンセル', () => dialog.close());
    cancel.autofocus = true;
    actions.append(
      cancel,
      button(
        '削除',
        () => {
          dialog.close();
          execute(
            key,
            items.map((item) => item.id),
          );
        },
        'danger',
      ),
    );
    dialog.append(
      title,
      el('p', 'ゴミ箱には移動しません。復元には再取得が必要です。'),
      list,
      el('strong', `合計 ${folderBytes(sum(items))}`),
      actions,
    );
    dialog.onclose = () => dialog.remove();
    root.append(dialog);
    dialog.showModal();
  }

  function choices(plan, running) {
    const panel = el('div', undefined, 'disk-panel cleanup-options');
    panel.append(el('h3', 'AIの整理候補'));
    for (const warning of plan.warnings) panel.append(el('p', warning, 'cleanup-warning'));
    if (!plan.items.length) {
      panel.append(el('p', '削除候補はありません。'));
      return panel;
    }
    const selected = new Set();
    const estimate = el('output');
    const review = button('削除内容を確認', () => confirmRemoval(plan.key, [...selected]), 'danger');
    function update() {
      const gain = sum([...selected]);
      estimate.textContent = `${selected.size}件選択・${folderBytes(gain)} 解放見込み　整理後の空き ${share(plan.free + gain, plan.total)}　目標まで ${folderBytes(Math.max(0, Math.ceil((plan.total * plan.goal) / 100) - plan.free - gain))}`;
      review.disabled = running || !selected.size;
    }
    const held = el('details');
    const count = plan.items.filter((x) => !x.enabled).length;
    held.append(el('summary', '選択できない項目と理由（' + count + '件）'));
    for (const item of plan.items) {
      const label = el('label', undefined, 'checkbox');
      const check = el('input');
      check.autocomplete = 'off';
      check.checked = false;
      check.type = 'checkbox';
      check.disabled = running || !item.enabled;
      check.onchange = () => {
        if (check.checked) selected.add(item);
        else selected.delete(item);
        update();
      };
      label.append(
        check,
        el('strong', item.id + ' · ' + item.name),
        el('span', folderBytes(item.size) + ' ・ ' + share(item.size, plan.total)),
      );
      if (!item.enabled) label.append(el('span', '選択不可', 'muted'));
      const details = el('dl');
      details.append(
        fact('用途', item.summary),
        fact('削除の影響', item.risk),
        fact('復元方法', item.restore),
      );
      (item.enabled ? panel : held).append(label, details);
    }
    const actions = el('div', undefined, 'cleanup-actions');
    actions.append(estimate, review);
    if (count < plan.items.length) panel.append(actions);
    if (count) panel.append(held);
    update();
    return panel;
  }

  function historyRows(history) {
    const list = el('ul');
    const statuses = {
      deleted: '削除済み',
      failed: '失敗',
      skipped: 'スキップ',
      success: '成功',
      error: 'エラー',
    };
    for (const entry of history) {
      const row = el('li');
      row.append(el('strong', entry.date));
      for (const item of entry.items) {
        row.append(el('p', `${item.name}　${statuses[item.status] ?? item.status}`));
        if (item.restore) row.append(el('p', `復元方法　${item.restore}`, 'muted'));
      }
      list.append(row);
    }
    if (!history.length) list.append(el('li', '履歴はありません。'));
    return list;
  }

  async function execute(key, ids, review = false, analysis = false) {
    reload.disabled = true;
    body.replaceChildren();
    notice.textContent = analysis
      ? '容量分析を開始しています…'
      : review
        ? 'AIに候補の調査を依頼しています…'
        : '削除を依頼しています…';
    try {
      await api('cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          analysis ? { analysis: true } : review ? { review: true } : { key, ids, confirm: true },
        ),
      });
    } catch {
      notice.textContent = '依頼の受付を確認できません。再読込して実行状況と履歴を確認してください。';
      reload.disabled = false;
      return;
    }
    tracking = true;
    await load();
  }

  async function load() {
    clearTimeout(timer);
    reload.disabled = true;
    body.inert = true;
    try {
      const {
        enabled,
        plan,
        history,
        running,
        reviewAvailable,
        analysis,
        progress: job,
        notice: message,
        free,
        total,
      } = await api('cleanup');
      body.replaceChildren();
      renderProgress(job, running);
      if (!enabled) {
        notice.textContent = 'ディスク整理は無効です。管理者が拡張の起動設定で有効にできます。';
        tracking = false;
        return;
      }
      notice.textContent = running
        ? job
          ? '再調査ではファイルを削除しません。'
          : '選択した項目を削除しています。完了後に履歴を表示します。'
        : (message || '') +
          (job?.finishedAt ? '　所要時間 ' + duration(job.finishedAt - job.startedAt) : '');
      body.append(el('p', '現在の空き ' + folderBytes(free) + ' ・ ' + share(free, total)));
      if (reviewAvailable && !running)
        body.append(
          button(
            'AIで候補を再調査',
            () => {
              if (
                window.confirm(
                  '親xangiに容量と削除候補の調査を依頼します。現在の候補は更新されます。削除は行いません。',
                )
              )
                execute(null, [], true);
            },
            'quiet',
          ),
        );
      tracking = running;
      if (running) return;
      body.append(
        diskAnalysis(analysis, free, total, () => {
          if (
            window.confirm(
              '同じディスクのファイル名と容量を集計し、大きなファイルの重複を照合します。数分かかる場合があります。削除やAIへの送信は行いません。',
            )
          )
            execute(null, [], false, true);
        }),
      );
      if (plan) body.append(overview(plan), choices(plan, running));
      else if (!running && !reviewAvailable)
        body.append(el('p', 'AIに「ディスク整理して」と依頼し、整理案の作成後に再読込してください。'));
      body.append(el('h3', '実行結果と履歴', 'cleanup-title'), historyRows(history));
    } catch {
      body.replaceChildren();
      notice.textContent = tracking
        ? '実行状況を再確認しています…'
        : '整理情報を取得できません。再読込してください。';
    } finally {
      body.inert = false;
      reload.disabled = false;
      if (tracking) timer = setTimeout(load, 3000);
    }
  }
  load();
})();
