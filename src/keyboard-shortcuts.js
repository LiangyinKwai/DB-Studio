const textInputTags = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export const editorSearchPhrases = {
  Find: '查找', next: '下一处', previous: '上一处', all: '全选匹配',
  'match case': '区分大小写', regexp: '正则', 'by word': '整词',
  close: '关闭查找', replace: '替换', 'replace all': '全部替换', Replace: '替换',
  'Go to line': '跳转到行', go: '跳转', 'current match': '当前匹配', 'on line': '所在行',
  'replaced $ matches': '已替换 $ 处匹配', 'replaced match on line $': '已替换第 $ 行的匹配',
};

/**
 * Return whether the document-level shortcut handler may act on an event
 * target. Text editing controls should keep modifier shortcuts for themselves
 * while the SQL editor (CodeMirror) continues to support ⌘/Ctrl+Enter.
 */
export function canHandleGlobalShortcut(target) {
  if (!target) return true;

  // CodeMirror also contains native controls in the find/replace panel.
  // Ctrl+Enter there must not submit the statement behind the panel.
  if (textInputTags.has(String(target.tagName || "").toUpperCase())) return false;
  if (target.closest?.(".cm-search")) return false;

  if (typeof target.closest === "function" && target.closest(".cm-editor")) {
    return true;
  }

  return !target.isContentEditable;
}

// macOS WebKit can skip buttons and checkboxes in its default Tab sequence.
// Give native controls an explicit place in DOM order. Keep disabled controls,
// initial focus, roving tabindex and the editor's own keyboard handling intact.
export function initKeyboardNavigation(root = document) {
  const include = container => {
    for (const control of container.querySelectorAll("button:not([tabindex]),input:is([type=checkbox],[type=radio]):not([tabindex])")) {
      if (!control.closest('[aria-hidden="true"]')) control.tabIndex = 0;
    }
  };
  for (const toolbar of root.querySelectorAll("#queryToolbar, #tableToolbar, #workspaceStart, .app-header")) include(toolbar);
  // Dialog actions are also inserted after opening, e.g. a paged field list.
  root.addEventListener("keydown", event => {
    if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    const panel = event.target.closest?.("dialog[open], .cm-search");
    if (panel) include(panel);
  }, true);
}
