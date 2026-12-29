import { button, element, icon, renderTable } from './dialog.js';

// Render database integers as returned. Conversion through Number would
// silently round bigint keys and very long sequence progressions.
export function describeSequence({ column, next, collision, position }) {
  if (next === null) return `${column} 的序列已用尽，下次自动取号将失败。`;
  if (position === '1') return `${column} 的下一个编号 ${next} 已被占用，下次自动取号可能冲突。`;
  return `${column} 从 ${next} 开始取号，连续取号第 ${position} 次可能遇到已占用的 ${collision}。`;
}

export function confirmationTime(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// Use the native deadline so that time spent delivering or rendering the
// result counts. A suspended WebView can pause performance.now(), while a
// system time adjustment can move Date.now() backwards. Neither may extend
// an approval or revive it after expiration.
export function reviewTime({ validForMs, expiresAtMs }, wall = Date.now, monotonic = () => performance.now()) {
  if (!Number.isSafeInteger(validForMs) || !Number.isSafeInteger(expiresAtMs) || validForMs <= 0) return () => 0;
  const issued = expiresAtMs - validForMs;
  const start = wall();
  let left = Math.min(validForMs, expiresAtMs - start);
  let last = monotonic();
  return () => {
    const now = wall(), tick = monotonic();
    // Some WebViews round the wall clock. Allow for subsecond precision.
    if (now < issued - 1000) left = 0;
    // Keep counting from the shortest observed remainder. If the computer
    // slept and then corrected its clock, the countdown must not freeze
    // while the monotonic clock catches up with the earlier wall time.
    left = Math.max(0, Math.min(left - Math.max(0, tick - last), expiresAtMs - now));
    last = tick;
    return left;
  };
}

// A review can scroll the file/target panel out of sight. Keep both ends
// of the transfer visible in the fixed header, including at minimum height.
export function pinImportSource(find, file, target, table) {
  const body = find('.kb-body'), panel = find('.kb-source-panel');
  const subtitle = find('.kb-title p');
  const label = `${file} → ${target} / ${table}`;
  panel.tabIndex = -1;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', label);
  const jump = button('', null, () => {
    body.scrollTop = 0;
    panel.focus({ preventScroll: true });
  }, 'kb-link kb-source-jump');
  jump.hidden = true;
  jump.title = `查看文件与目标表 · ${label}`;
  jump.setAttribute('aria-label', jump.title);
  jump.append(element('bdi', file, 'kb-ellipsis'), icon('ArrowRight', 14),
    element('bdi', target, 'kb-ellipsis'), '/', element('bdi', table, 'kb-ellipsis'));
  subtitle.after(jump);
  function sync() {
    const show = body.scrollTop > 24 || document.activeElement === jump;
    if (subtitle.hidden === show) return;
    subtitle.hidden = show;
    jump.hidden = !show;
  }
  body.addEventListener('scroll', sync, { passive: true });
  jump.addEventListener('blur', sync);
}

export function showCountdown(host, remaining, expire, caption = '确认剩余') {
  const timer = element('time', null, 'kb-confirm-time');
  const label = element('span');
  timer.setAttribute('role', 'timer');
  timer.append(icon('Clock3', 15), label);
  host.append(timer);
  let timeout, stopped = false;
  function stop() {
    stopped = true;
    clearTimeout(timeout);
    document.removeEventListener('visibilitychange', update);
    window.removeEventListener('focus', update);
    timer.remove();
  }
  function update() {
    if (stopped) return;
    clearTimeout(timeout);
    const left = remaining();
    if (left <= 0) {
      stop();
      expire();
      return;
    }
    timer.dateTime = `PT${Math.ceil(left / 1000)}S`;
    label.textContent = `${caption} ${confirmationTime(left)}`;
    timer.classList.toggle('kb-ending', left <= 60000);
    timeout = setTimeout(update, Math.ceil(left) % 1000 || 1000);
  }
  document.addEventListener('visibilitychange', update);
  window.addEventListener('focus', update);
  update();
  return stop;
}

const fieldRoles = {
  mapped: '已映射', automatic: '自动取值', generated: '生成列', omitted: '未映射',
};

export function showInsertSample(host, sample, total) {
  host.open = false;
  host.hidden = true;
  host.replaceChildren();
  if (!sample?.rows?.length) return;
  const { columns, rows, roles, columnCount, clipped } = sample;
  const summary = element('summary', '副本新增样例');
  const width = columns.length < columnCount ? `前 ${columns.length} 列，共 ${columnCount} 列` : `${columnCount} 列`;
  summary.append(element('small', `${rows.length} / ${total.toLocaleString()} 行 · ${width}`));
  const grid = element('div', null, 'kb-grid');
  grid.tabIndex = 0;
  grid.setAttribute('role', 'region');
  grid.setAttribute('aria-label', '隔离副本新增的记录');
  renderTable(grid, columns, rows, { kind: 'sample' });
  grid.querySelectorAll('th').forEach((th, index) => {
    const role = roles[index];
    th.scope = 'col';
    th.dataset.role = role;
    th.append(element('small', fieldRoles[role]));
  });
  const note = '仅显示本次试导入新增的记录。顺序可能与文件不同，正式写入时编号和默认值可能变化。';
  host.append(summary, grid, element('small', note + (clipped ? '长值已截断。' : '')));
  host.hidden = false;
}

export function showSequenceWarnings(host, warnings, mapping, locate) {
  host.replaceChildren();
  host.hidden = !warnings?.length;
  if (host.hidden) return false;
  const title = element('strong', '自增编号预警', 'kb-row');
  title.prepend(icon('CircleAlert'));
  const list = element('ul');
  for (const warning of warnings) {
    const item = element('li', describeSequence(warning));
    const index = mapping.indexOf(warning.column);
    if (index >= 0) {
      const link = button('查看映射', 'LocateFixed', () => locate(index));
      link.setAttribute('aria-label', `查看 ${warning.column} 的字段映射`);
      item.append(link);
    }
    list.append(item);
  }
  host.append(title, list, element('small', '按副本快照推算。显式写入编号不会自动推进序列，原库并发写入可能改变取号顺序。'));
  return warnings.some(item => item.next === null || item.position === '1');
}
