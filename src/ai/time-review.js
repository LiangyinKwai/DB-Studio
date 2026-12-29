import { button, element, modal, reviewPager, renderTable, status } from './dialog.js';
import { describeTime } from './import-time.js';

const count = value => value.toLocaleString();
const key = (row, field) => `${row}:${field}`;
const pageSize = 24;

export function showTimeReview(host, review, conversion, draft, reveal, canEdit) {
  if (!review) {
    status(host, '');
    return;
  }
  const summary = conversion ?
    `已核对 ${conversion.samples.length} 个转换样例 · ${conversion.timezone}` :
    conversion === null ? '副本未返回时间样例' : describeTime(review.flags);
  status(host, `${count(review.total)} 个日期时间值需核对 · ${summary}`, 'warning');
  host.append(button('核对时间', 'Clock3', () => {
    if (canEdit()) openTimeReview(review, conversion, draft, reveal);
  }));
}

// Keep the date and offset legible when two values are compared in a
// narrow column. The spans don't add characters to copied timestamps.
function groupTime(cell) {
  const value = cell.textContent;
  const parts = /^(\d{4}-\d\d?-\d\d?|\d\d?[./-]\d\d?[./-]\d{4})?([ T]?\d\d?:\d\d(?::\d\d(?:\.\d+)?)?)(.*)$/i.exec(value);
  if (!parts) return;
  cell.replaceChildren(...parts.slice(1).filter(Boolean).map(part => element('span', part)));
}

function openTimeReview(review, conversion, draft, reveal) {
  const { total, examples } = review;
  const data = draft.data;
  const { dialog, find, show } = modal({
    className:'kb-times', title:'核对日期和时间', symbol:'Clock3',
    subtitle:conversion ? `副本时区 ${conversion.timezone} · DateStyle ${conversion.dateStyle}` :
      '按 PostgreSQL 目标类型在本机检查',
    body:`<div class="kb-row">
        <strong role="status"></strong>
        <label class="kb-check" data-time-examples hidden><input type="checkbox">只看转换样例</label>
      </div>
      <div class="kb-grid" aria-label="日期时间转换核对" tabindex="0"></div>
      <div class="kb-note"><i data-kb-icon="ShieldCheck"></i><span></span></div>`,
    actions:`<div class="kb-row" data-pages hidden></div><span class="kb-spacer"></span>
      <button class="primary-btn" type="button" data-close>返回导入</button>`,
  });
  const results = new Map((conversion?.samples || []).map(item => [key(item.row, item.field), item]));
  const filter = find('[data-time-examples]'), samples = filter.querySelector('input');
  filter.hidden = !conversion || total <= examples.length;
  samples.checked = !filter.hidden;
  const note = conversion ? '副本按同一时区、日期顺序和字段精度转换样例。UTC 仅用于对照带时区的时间戳。'
    : conversion === null ? '本次未能获取转换样例，试导入结果不受影响。'
    : '完成 Docker 试导入后，可按连接设置核对最多 24 个转换样例。';
  find('.kb-note span').textContent = note + ' 点击数据序号可返回单元格修正。';
  const grid = find('.kb-grid');
  const pager = reviewPager(find('[data-pages]'), {
    previous:'上一页时间值', jump:'跳至时间核对页', next:'下一页时间值',
  }, draw);
  function draw(page) {
    const size = samples.checked ? examples.length : total;
    const pages = Math.ceil(size / pageSize);
    const start = (page - 1) * pageSize;
    const items = samples.checked ? examples : review.page(start, pageSize);
    find('[role=status]').textContent = samples.checked ? `已转换 ${size} / ${count(total)} 个值` :
      `第 ${count(start + 1)}–${count(start + items.length)} 个，共 ${count(total)} 个值`;
    const columns = ['数据序号','目标字段','当前值','需核对'];
    if (conversion) columns.push('副本转换');
    renderTable(grid, columns, items.map(({ row, group }) => {
      const value = draft.read({ row, column:group.column }).value;
      const record = [row, group.field, value, describeTime(group.masks[row - 1])];
      if (conversion) record.push(results.get(key(row, group.field))?.value || '未抽样');
      return record;
    }));
    const lines = grid.querySelector('tbody').rows;
    items.forEach(({ row, group }, i) => {
      const cells = lines[i].cells;
      for (let j = 2; j < cells.length; j++) cells[j].dataset.label = columns[j];
      groupTime(cells[2]);
      const source = data.sourceRows?.[row - 1];
      const label = `第 ${count(row)} 条`;
      const link = button(label, 'LocateFixed', () => {
        dialog.close();
        reveal({ row, column:group.column });
      });
      link.setAttribute('aria-label', `定位第 ${row} 条的 ${group.field}`);
      cells[0].replaceChildren(link);
      if (source && source !== row) cells[0].append(element('small', `原第 ${count(source)} 条`));
      cells[1].title = `${data.columns[group.column]} → ${group.field}`;
      if (conversion) {
        const result = results.get(key(row, group.field));
        if (result) groupTime(cells[4]);
        if (result?.utc) {
          const utc = element('small', result.utc);
          groupTime(utc);
          utc.prepend('UTC ');
          cells[4].append(utc);
        }
        if (!result) cells[4].classList.add('kb-empty');
      }
    });
    grid.scrollTop = grid.scrollLeft = 0;
    pager(page, pages);
  }
  samples.addEventListener('change', () => draw(1));
  draw(1);
  show();
}
