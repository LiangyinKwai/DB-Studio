import { createSelectCatalog } from '../app-select.js';
import { button, element, icon, message, reviewPager, status } from './dialog.js';
import { localMappings, mappingInput, mappingRisk, profileColumn, profileColumns, reviewMappings, typeLabel } from './import.js';
import { requestSuggestion } from './request.js';

// One editor owns one exact sheet and delimiter. The parent replaces it on
// reload, so a delayed suggestion can never migrate to the next sheet.
export function createMappingEditor({ host, data, driver, fields, smart, ai, current, changed, pendingChanged, previewColumn }) {
  const profiles = profileColumns(data, driver);
  const manual = new Set(), accepted = new Map(), offered = new Map();
  let mapping = [], origin = '', page = 0, revision = 0;
  const pageSize = 32;
  host.innerHTML = `<div class="kb-row kb-map-toolbar">
    <strong>字段映射</strong><small data-count role="status"></small><span class="kb-spacer"></span>
    <input data-search type="search" placeholder="筛选文件列…" aria-label="筛选文件列" hidden>
    <button type="button" class="kb-link" data-undo hidden>撤销建议</button>
    <button type="button" class="secondary-btn" data-local>本地建议</button>
    <button type="button" class="secondary-btn kb-suggest" data-suggest>AI 建议映射</button>
  </div>
  <div class="kb-row kb-offers" hidden>
    <span class="kb-grow" aria-live="polite"></span>
    <button class="kb-link" type="button" data-locate hidden>定位下一项</button>
    <button class="kb-link" type="button" data-skip>忽略剩余</button>
    <button class="secondary-btn" type="button" data-bulk></button>
  </div>
  <div class="kb-status" data-info role="status" hidden></div>
  <div class="data-import-mapping">
    <div class="kb-map-line kb-map-head"><span>文件列</span><span>本地样例</span><span></span><span>目标字段</span><span>映射依据</span></div>
    <div data-lines></div>
  </div>
  <div class="kb-row kb-pages kb-field-pages" hidden></div>`;
  const find = selector => host.querySelector(selector);
  const local = find('[data-local]'), suggest = find('[data-suggest]'), undo = find('[data-undo]');
  const offers = find('.kb-offers'), bulk = find('[data-bulk]'), info = find('[data-info]');
  const lines = find('[data-lines]'), search = find('[data-search]');
  const pager = reviewPager(find('.kb-pages'), {
    previous: '上一页映射', jump: '跳至字段映射页', next: '下一页映射',
  }, value => { page = value - 1; drawPage(); });
  suggest.prepend(icon('ArrowRightLeft')); undo.prepend(icon('Undo2'));
  suggest.hidden = !ai;
  local.hidden = !smart;
  search.hidden = profiles.length <= 8;
  const eligible = fields.map((field, id) => ({ ...field, id })).filter(field => !field.generated);
  const byName = new Map(eligible.map(field => [field.name, field]));
  const attachChoices = createSelectCatalog(eligible.map(field => {
    const qualifier = field.identity ? ' · 自增' : field.primaryKey ? ' · 主键' : '';
    return [field.name, field.name + qualifier];
  }));
  function buildRow(profile) {
    const { name, id, kind, sample } = profile;
    const line = element('div', null, 'kb-map-line');
    line.dataset.row = String(id);
    const source = element('div', null, 'kb-source');
    const fieldName = element('strong', name, 'kb-ellipsis');
    const link = button('', null, () => previewColumn(id), 'kb-link kb-preview-field');
    link.title = `在数据预览中查看「${name}」`;
    link.setAttribute('aria-label', link.title);
    link.append(fieldName, icon('Eye', 13));
    const type = element('small', typeLabel[kind]);
    source.append(link, type);
    const example = element('span', sample || '无非空样例', 'kb-ellipsis kb-sample selectable-text');
    example.title = example.textContent;
    const target = element('div', null, 'kb-map-field');
    const select = element('select');
    select.setAttribute('aria-label', `目标字段 ${name}`);
    select.dataset.sourceColumn = String(id);
    select.add(new Option('跳过此列', ''));
    attachChoices(select, mapping[id]);
    select.addEventListener('change', () => {
      mapping[id] = select.value;
      accepted.delete(id);
      if (select.value) manual.add(id); else manual.delete(id);
      offered.delete(id);
      for (const [other, offer] of offered) if (offer.name === select.value) offered.delete(other);
      update(true);
    });
    target.append(select, element('small', null, 'kb-field-type'));
    const action = element('div', null, 'kb-review');
    line.append(source, example, icon('ArrowRight'), target, action);
    return line;
  }
  function drawPage() {
    const needle = search.value.toLowerCase().trim();
    const filtered = profiles.filter(p => p.name.toLowerCase().includes(needle));
    const pages = Math.ceil(filtered.length / pageSize);
    page = Math.max(0, Math.min(page, pages - 1));
    lines.replaceChildren(...filtered.slice(page * pageSize, (page + 1) * pageSize).map(buildRow));
    if (!filtered.length) lines.append(element('p', '没有匹配的文件列', 'kb-no-fields'));
    pager(page + 1, Math.max(1, pages));
    find('.data-import-mapping').scrollTop = 0;
    update(false);
  }
  function review(line) {
    const id = Number(line.dataset.row), offer = offered.get(id);
    const target = byName.get(mapping[id]);
    const select = line.querySelector('select');
    const skip = offer ? '尚未采纳' : '跳过此列';
    if (select.options[0].text !== skip) select.options[0].text = skip;
    if (select.value !== mapping[id]) select.value = mapping[id];
    const type = line.querySelector('.kb-field-type');
    type.title = target?.dataType || '';
    type.textContent = type.title.replace(/^character varying\b/i, 'varchar')
      .replace(/^timestamp with time zone\b/i, 'timestamptz')
      .replace(/^timestamp without time zone\b/i, 'timestamp')
      .replace(/^double precision\b/i, 'float8');
    const cell = line.querySelector('.kb-review');
    cell.replaceChildren();
    // A decision replaces its controls. Leave focus in this row without
    // arming another approval under a held Enter key.
    const decide = action => event => {
      const restore = event.detail === 0 || document.activeElement === event.currentTarget;
      action();
      if (restore) (line.querySelector('.app-select-trigger') || select).focus({ preventScroll:true });
    };
    const acceptedItem = accepted.get(id);
    const risk = smart && target ? mappingRisk(profiles[id], target) : '';
    line.dataset.state = risk || offer?.risk ? 'risk' : offer ? 'pending' : target ? 'matched' : 'skip';
    if (offer) {
      const type = fields[offer.target].dataType || '';
      const title = element('strong', type ? `${offer.name} · ${type}` : offer.name, 'kb-ellipsis');
      title.title = `建议映射到 ${offer.name}`;
      const text = element('div', null, 'kb-grow');
      const why = element('small', offer.risk || offer.reason);
      why.title = offer.reason;
      text.append(title, why);
      const accept = button(offer.risk ? '单独采纳' : '采纳', null, decide(() => take([offer])));
      accept.dataset.take = String(id);
      accept.setAttribute('aria-label', `采纳 ${profiles[id].name} 到 ${offer.name}`);
      const ignore = button('', 'X', decide(() => { offered.delete(id); update(false); }));
      ignore.title = '忽略此建议'; ignore.setAttribute('aria-label', `忽略 ${profiles[id].name} 的建议`);
      cell.append(text, accept, ignore);
      return;
    }
    const reason = risk || acceptedItem?.reason || (target ? manual.has(id) ? '手动指定' : '同名匹配' : '未映射，导入时跳过');
    const detail = element('div', null, 'kb-grow');
    if (acceptedItem) detail.append(element('strong', `${acceptedItem.origin} · 已采纳`, 'kb-ellipsis'));
    const text = element('span', reason);
    text.title = reason;
    detail.append(text);
    if (risk || target) cell.append(icon(risk ? 'CircleAlert' : 'CircleCheck', 14));
    cell.append(detail);
    if (acceptedItem) {
      const revert = button('撤销', null, decide(() => undoItems([id])));
      revert.dataset.revert = String(id);
      revert.setAttribute('aria-label', `撤销 ${profiles[id].name} 到 ${acceptedItem.name} 的映射`);
      cell.append(revert);
    }
  }
  function update(commit) {
    if (commit) {
      revision++;
      status(info, '');
      changed([...mapping], accepted.size, offered.size);
    }
    const count = mapping.filter(Boolean).length;
    find('[data-count]').textContent = `已映射 ${count} / ${mapping.length} 列`;
    const canSuggest = count < mapping.length && byName.size > new Set(mapping.filter(Boolean)).size;
    suggest.disabled = local.disabled = Boolean(offered.size || !canSuggest);
    suggest.title = offered.size ? '请先核对已有建议' : canSuggest ? '选择要发送的字段名和类型' : '没有待映射的文件列或可用的目标字段';
    local.title = !offered.size && canSuggest ? '按本地别名规则建议，不连接模型' : suggest.title;
    undo.hidden = !accepted.size;
    offers.hidden = !offered.size;
    if (offered.size) {
      const safe = [...offered.values()].filter(item => !item.risk).length;
      offers.querySelector('span').textContent = `${origin} · ${offered.size} 项待核对${safe < offered.size ? '，风险项需单独确认' : ''}`;
      bulk.hidden = !safe;
      bulk.textContent = `采纳 ${safe} 项`;
    }
    lines.querySelectorAll('[data-row]').forEach(review);
    find('[data-locate]').hidden = profiles.length <= 3;
    if (!commit) pendingChanged(offered.size);
  }
  let lastLocated = -1;
  function locateNext(focusAction = true) {
    if (!offered.size) return;
    const ids = [...offered.keys()].sort((a, b) => a - b);
    const id = ids.find(index => index > lastLocated) ?? ids[0];
    lastLocated = id;
    search.value = '';
    page = Math.floor(id / pageSize);
    drawPage();
    const line = lines.querySelector(`[data-row="${id}"]`);
    line?.querySelector(focusAction ? '[data-take]' : '.kb-preview-field').focus({ preventScroll: true });
    line?.scrollIntoView({ block: 'center' });
  }
  find('[data-locate]').addEventListener('click', () => locateNext());
  function take(items) {
    const occupied = new Set(mapping);
    for (const item of items) {
      if (mapping[item.source] || occupied.has(item.name)) continue;
      occupied.add(item.name);
      mapping[item.source] = item.name;
      accepted.set(item.source, { ...item, origin });
      offered.delete(item.source);
    }
    update(true);
  }
  function undoItems(ids) {
    for (const id of ids) { mapping[id] = ''; accepted.delete(id); }
    update(true);
  }
  async function getSuggestions(remote) {
    const version = revision;
    const valid = () => current() && version === revision;
    try {
      const input = mappingInput(profiles, fields, mapping, manual);
      const request = remote ? await requestSuggestion({ ai, input, current: valid,
        privacy: '只发送所选列名、类型及主键和必填标记。可改用别名。数据行、样例和文件路径保留在本机。',
      }) : { value: { mappings: localMappings(input) }, payload: input, model: '本地别名' };
      if (!request || !valid()) return;
      const proposed = reviewMappings(request.payload, request.value.mappings, profiles, fields, mapping);
      if (!proposed.length) {
        status(info, remote ? '模型没有给出确定的映射，请手动选择目标字段。' : '未找到唯一的本地别名，可手动选择或使用 AI 建议。');
        return;
      }
      status(info, '');
      origin = request.model;
      offered.clear();
      proposed.forEach(item => offered.set(item.source, item));
      search.value = '';
      lastLocated = -1;
      page = Math.floor(proposed[0].source / pageSize);
      drawPage();
      const first = lines.querySelector('[data-take]');
      first?.focus({ preventScroll:true });
      first?.closest('[data-row]').scrollIntoView({ block: 'nearest' });
    } catch (error) {
      if (valid()) status(info, message(error), 'error');
    }
  }
  function finishReview() {
    if (offered.size) return locateNext(false);
    const control = [undo, local, suggest].find(item => !item.hidden && !item.disabled);
    (control || lines.querySelector('.app-select-trigger') || search).focus({ preventScroll:true });
  }
  bulk.addEventListener('click', () => {
    take([...offered.values()].filter(item => !item.risk));
    finishReview();
  });
  find('[data-skip]').addEventListener('click', () => { offered.clear(); update(false); finishReview(); });
  undo.addEventListener('click', () => { undoItems([...accepted.keys()]); finishReview(); });
  suggest.addEventListener('click', () => void getSuggestions(true));
  local.addEventListener('click', () => void getSuggestions(false));
  search.addEventListener('input', () => { page = 0; drawPage(); });
  function locateField(index) {
    const match = () => lines.querySelector(`[data-row="${index}"]`);
    if (!match()) {
      search.value = '';
      page = Math.floor(index / pageSize);
      drawPage();
    }
    const row = match();
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    // App selectors are upgraded by the shared MutationObserver.
    requestAnimationFrame(() => {
      if (current() && row.isConnected) (row.querySelector('.app-select-trigger') || row.querySelector('select')).focus({ preventScroll: true });
    });
  }
  function refreshColumn(id) {
    const profile = profiles[id] = profileColumn(data, id, driver);
    const offer = offered.get(id);
    if (offer) offer.risk = mappingRisk(profile, fields[offer.target]);
    const line = lines.querySelector(`[data-row="${id}"]`);
    if (line) {
      line.querySelector('.kb-source small').textContent = typeLabel[profile.kind];
      const sample = line.querySelector('.kb-sample');
      sample.title = sample.textContent = profile.sample || '无非空样例';
    }
    revision++;
    update(false);
  }
  function replaceRows(next) {
    // The same columns and mapping survive a split. Samples and inferred
    // types must describe only the rows still eligible for this batch.
    data = next;
    revision++;
    offered.clear();
    status(info, '');
    profiles.splice(0, profiles.length, ...profileColumns(data, driver));
    drawPage();
    changed([...mapping], accepted.size, 0);
  }
  return { start(initial) { mapping = [...initial]; drawPage(); changed([...mapping], 0, 0); },
    profiles, locateField, refreshColumn, replaceRows };

}
