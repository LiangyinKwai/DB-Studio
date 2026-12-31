const textInputTags = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * Return whether the document-level shortcut handler may act on an event
 * target. Text editing controls should keep modifier shortcuts for themselves
 * while the SQL editor (CodeMirror) continues to support ⌘/Ctrl+Enter.
 */
export function canHandleGlobalShortcut(target) {
  if (!target) return true;

  if (typeof target.closest === "function" && target.closest(".cm-editor")) {
    return true;
  }

  if (target.isContentEditable) return false;

  const tagName = String(target.tagName || "").toUpperCase();
  return !textInputTags.has(tagName);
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
    const dialog = event.target.closest?.("dialog[open]");
    if (dialog) include(dialog);
  }, true);
}
