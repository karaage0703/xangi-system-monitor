// Read-only snapshot. Sliders stay in the browser and have no cleanup IDs.
function diskAnalysis(data, free, total, refresh) {
  const panel = el('div', undefined, 'disk-panel analysis');
  const head = el('div', undefined, 'analysis-head');
  head.append(el('h3', '容量分析'), button(data ? '分析を更新' : '容量を分析', refresh, 'quiet'));
  panel.append(head);
  if (!data) {
    panel.append(
      el('p', '大きい順にファイルを集計し、累積占有率、重複、目標までの空き容量を確認できます。'),
    );
    return panel;
  }
  const ratio = (n, d) => (d > 0 ? ((100 * n) / d).toFixed(2) + '%' : '—');
  const bar = (n, d) => {
    const track = el('span', undefined, 'dist-track');
    const fill = el('span');
    fill.style.width = Math.min(100, (100 * n) / (d || 1)) + '%';
    track.setAttribute('aria-hidden', 'true');
    track.append(fill);
    return track;
  };
  const fold = (name) => {
    const block = el('details');
    block.append(el('summary', name));
    panel.append(block);
    return block;
  };
  panel.append(
    el(
      'p',
      new Date(data.at * 1000).toLocaleString('ja-JP') +
        ' 集計 ・ ' +
        data.root +
        ' ・ 使用量 ' +
        folderBytes(data.used) +
        ' / 総容量 ' +
        folderBytes(data.total),
      'muted',
    ),
  );
  const grid = el('div', undefined, 'analysis-grid');
  const plot = el('div'),
    sim = el('div');
  grid.append(plot, sim);
  panel.append(grid);
  plot.append(el('h4', '大きいファイルの累積占有率'));
  const legend = el('div', undefined, 'dist-row dist-legend');
  for (const t of ['上位', '累積容量', '使用量比', '全容量比']) legend.append(el('span', t));
  plot.append(legend);
  for (const [count, size] of data.curve) {
    const row = el('div', undefined, 'dist-row');
    const cell = el('div', folderBytes(size));
    cell.append(bar(size, data.used));
    row.append(
      el('span', count.toLocaleString() + '件'),
      cell,
      el('strong', ratio(size, data.used)),
      el('span', ratio(size, data.total)),
    );
    plot.append(row);
  }
  plot.append(
    el(
      'p',
      '8 MiB以上の通常ファイル。ハードリンクは1回だけ集計。走査警告 ' +
        data.warnings +
        ' 件。権限で読めない領域は順位から除外。',
      'muted',
    ),
  );
  const goal = el('input');
  goal.type = 'number';
  goal.min = '1';
  goal.max = '100';
  goal.value = '70';
  goal.id = 'disk-goal';
  const goalLabel = el('label', '目標の空き率 ');
  goalLabel.append(goal, ' %');
  const result = el('output');
  result.className = 'analysis-output';
  sim.append(
    el('h4', '空き容量シミュレーション'),
    goalLabel,
    result,
    el('p', '各分類で空けられる割合を仮定。試算のみで、ファイルは削除されません。', 'muted'),
  );
  const knobs = [];
  function update() {
    const gain = knobs.reduce((sum, [slider, n]) => sum + (n * slider.valueAsNumber) / 100, 0);
    if (!goal.value || !goal.validity.valid) {
      result.textContent = '目標を1〜100の整数で入力してください。';
      return;
    }
    const gap = Math.ceil((total * goal.valueAsNumber) / 100) - free - gain;
    result.replaceChildren(
      el('strong', ratio(free, total) + ' → ' + ratio(free + gain, total)),
      bar(free + gain, total),
      el(
        'span',
        '解放 ' +
          folderBytes(Math.round(gain)) +
          ' ・ ' +
          (gap > 0 ? 'あと ' + folderBytes(Math.ceil(gap)) : '目標達成の見込み'),
      ),
    );
  }
  goal.oninput = update;
  const entries = Object.entries(data.groups);
  if (data.docker) {
    entries.push(
      ['Docker 未参照イメージ', data.docker.Images],
      ['Docker ビルドキャッシュ', data.docker['Build Cache']],
    );
  }
  for (const [name, size] of entries.filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1])) {
    const label = el('label', undefined, 'analysis-slider');
    const slider = el('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '1';
    slider.value = '0';
    slider.setAttribute('aria-label', name);
    const value = el('b', '0%');
    slider.oninput = () => {
      value.textContent = slider.value + '%';
      update();
    };
    label.append(el('span', name), el('span', folderBytes(size)), slider, value);
    sim.append(label);
    knobs.push([slider, size]);
  }
  sim.append(
    button(
      '試算をリセット',
      () => {
        goal.value = '70';
        for (const [input] of knobs) {
          input.value = '0';
          input.oninput();
        }
        update();
      },
      'quiet',
    ),
  );
  sim.append(
    el(
      'p',
      '分類はホーム内の単一リンクの大容量ファイルと、ディスク上の node_modules。稼働中のものも含みます。' +
        (data.docker
          ? 'Dockerは回収可能表示を別集計。共有分などで実際の空きは変わります。'
          : 'Dockerは集計対象外です。'),
      'muted',
    ),
  );
  update();
  const ranked = fold('ファイル上位 ' + data.top.length + ' 件 ・ パスと累積割合');
  data.top.forEach((file, i) => {
    const row = el('div', undefined, 'analysis-file');
    row.append(
      el('b', String(i + 1)),
      el('span', file.name + (file.links > 1 ? '（リンク ' + file.links + '）' : '')),
      el('strong', folderBytes(file.size)),
      el('span', '累積 ' + ratio(file.cumulative, data.used)),
    );
    ranked.append(row);
  });
  const dup = fold(
    '重複 ' + data.duplicateCount + ' 組 ・ 各組1つを残すと最大 ' + folderBytes(data.extra),
  );
  dup.append(
    el(
      'p',
      'ホーム内の単一リンクで256 MiB以上、同じサイズのファイルをSHA-256で照合。照合できなかったもの ' +
        data.skipped +
        ' 件。上位100組まで表示。参照先が異なる場合があるため試算に重ねて加算しません。',
    ),
  );
  for (const item of data.duplicates) {
    const group = el('div', undefined, 'analysis-group');
    group.append(el('strong', item.names.length + ' 件 ・ 重複分 ' + folderBytes(item.extra)));
    for (const path of item.names) group.append(el('div', path));
    dup.append(group);
  }
  return panel;
}
