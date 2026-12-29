import { MAX_IMPORT_BYTES } from '../data-transfer.js';
import { encodeIssueFile } from '../import-issues.js';
import { message, modal, status } from './dialog.js';

const count = n => n.toLocaleString();

// Offer a separate batch only for an actual native inspection. Imported
// reports can guide the user to a cell, but never decide which rows to omit.
export function offerImportBatch({ fileName, data, issues, saved, save, current, separate }) {
  const total = data.rows.length, remaining = total - issues.length;
  if (!remaining || !issues.length || !current()) return;
  const prompt = modal({
    className: 'kb-split-import', title: '分开处理问题行', subtitle: fileName, symbol: 'FileSpreadsheet',
    body: `<div class="kb-metrics">
        <div><small>当前文件</small><b data-full-count></b></div>
        <div><small>另存待修正</small><b data-deferred-count></b></div>
        <div><small>本批待预演</small><b data-batch-count></b></div>
      </div>
      <p data-split-note></p>
      <div class="kb-note"><i data-kb-icon="ShieldCheck"></i><span>本批需重新试导入。写入前可恢复整批，导入操作不会修改原文件。</span></div>
      <div class="kb-status" role="alert" hidden></div>`,
    actions: `<button type="button" class="secondary-btn" data-close>保留整批</button>
      <button type="button" class="primary-btn" data-confirm-split></button>`,
  });
  const { find, dialog, lock } = prompt;
  find('[data-full-count]').textContent = count(total);
  find('[data-deferred-count]').textContent = count(issues.length);
  find('[data-batch-count]').textContent = count(remaining);
  find('[data-split-note]').textContent = saved ?
    `已另存全部 ${count(issues.length)} 条问题记录。切换后只处理其余 ${count(remaining)} 条，问题文件可单独导入修正。` :
    '先将全部问题记录另存为 JSON，包括筛选外的记录、未映射列和本次修正。请妥善保管文件，稍后可以单独导入修正。';
  const confirm = find('[data-confirm-split]'), feedback = find('.kb-status');
  confirm.textContent = saved ? `处理其余 ${count(remaining)} 条` : '另存并分批';
  confirm.addEventListener('click', async () => {
    if (confirm.disabled || !current()) return;
    confirm.disabled = true;
    lock(true);
    try {
      const contents = encodeIssueFile(data, issues);
      if (new Blob([contents]).size > MAX_IMPORT_BYTES) {
        throw Error('问题行 JSON 超过 20 MiB，无法整份重新导入。请先拆分原文件或减少问题行。');
      }
      if (!saved && !await save(contents)) {
        status(feedback, '已取消保存，仍保留整批数据。');
        return;
      }
      if (!current()) throw Error('数据已改变，请重新逐行检查');
      separate();
      dialog.close();
    } catch (error) {
      status(feedback, message(error), 'error');
    } finally {
      lock(false);
      confirm.disabled = false;
    }
  });
  prompt.show();
  find('.kb-footer [data-close]').focus();
}
