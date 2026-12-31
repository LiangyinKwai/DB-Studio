const DEFAULT_LAYOUT = Object.freeze({
  connectionsWidth: 228,
  objectsWidth: 260,
  navigationMode: "auto",
  stackWidth: 268,
  stackHeight: 242,
  editorSize: 40,
  historyHeight: 240,
  historyCollapsed: true,
  connectionsCollapsed: false,
  objectsCollapsed: false,
});

const LIMITS = Object.freeze({
  connectionsMin: 160,
  connectionsMax: 360,
  objectsMin: 190,
  objectsMax: 460,
  mainMin: 400,
  editorMin: 100,
  resultsMin: 180,
  connectionsSectionMin: 160,
  objectsSectionMin: 180,
  stackMin: 222,
  stackMax: 420,
  historyHeading: 48,
  historyExpandedMin: 132,
  columnSeparator: 1,
  restoreRail: 32,
  rowSeparator: 1,
});

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const numberOr = (value, fallback) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

export function normalizeLayout(value = {}) {
  if (!value || typeof value !== "object") value = {};
  return {
    navigationMode: ["columns", "stack"].includes(value.navigationMode) ? value.navigationMode : "auto",
    stackWidth: clamp(numberOr(value.stackWidth, DEFAULT_LAYOUT.stackWidth), LIMITS.stackMin, LIMITS.stackMax),
    stackHeight: Math.max(LIMITS.connectionsSectionMin, numberOr(value.stackHeight, DEFAULT_LAYOUT.stackHeight)),
    connectionsWidth: clamp(
      numberOr(value.connectionsWidth, DEFAULT_LAYOUT.connectionsWidth),
      LIMITS.connectionsMin,
      LIMITS.connectionsMax,
    ),
    objectsWidth: clamp(
      numberOr(value.objectsWidth, DEFAULT_LAYOUT.objectsWidth),
      LIMITS.objectsMin,
      LIMITS.objectsMax,
    ),
    editorSize: clamp(
      numberOr(value.editorSize, DEFAULT_LAYOUT.editorSize),
      0,
      100,
    ),
    historyHeight: Math.max(
      LIMITS.historyExpandedMin,
      numberOr(value.historyHeight, DEFAULT_LAYOUT.historyHeight),
    ),
    historyCollapsed: value.historyCollapsed !== false,
    connectionsCollapsed: value.connectionsCollapsed === true,
    objectsCollapsed: value.objectsCollapsed === true,
  };
}

/** Fit preferred pane sizes to the current window without discarding saved preferences. */
export function calculateWorkspaceLayout(preferences, width, height, sidebarHeight = height, hasObjects = false) {
  const layout = normalizeLayout(preferences);
  width = Math.max(0, numberOr(width, 0));
  height = Math.max(
    LIMITS.editorMin + LIMITS.resultsMin + LIMITS.rowSeparator,
    numberOr(height, 0),
  );
  let connectionsVisible = !layout.connectionsCollapsed;
  let objectsVisible = !layout.objectsCollapsed;
  const minimum = () =>
    LIMITS.mainMin +
    (connectionsVisible ? LIMITS.connectionsMin + LIMITS.columnSeparator : LIMITS.restoreRail) +
    (objectsVisible ? LIMITS.objectsMin + LIMITS.columnSeparator : LIMITS.restoreRail);
  if (width < minimum() && connectionsVisible && objectsVisible)
    connectionsVisible = false;
  if (width < minimum() && connectionsVisible) connectionsVisible = false;
  if (width < minimum() && objectsVisible) objectsVisible = false;

  let connectionsWidth = connectionsVisible ? layout.connectionsWidth : 0;
  let objectsWidth = objectsVisible ? layout.objectsWidth : 0;
  const stacked = hasObjects && connectionsVisible && objectsVisible
    && sidebarHeight >= LIMITS.connectionsSectionMin + LIMITS.objectsSectionMin + LIMITS.historyExpandedMin + 2
    && (layout.navigationMode === "stack" || (layout.navigationMode === "auto" && width < 1240));
  const separators =
    (Number(connectionsVisible) + Number(objectsVisible && !stacked)) *
    LIMITS.columnSeparator;
  const connectionsRailWidth = connectionsVisible ? 0 : LIMITS.restoreRail;
  const objectsRailWidth = objectsVisible ? 0 : LIMITS.restoreRail;
  const railSpace = connectionsRailWidth + objectsRailWidth;
  const available = Math.max(0, width - LIMITS.mainMin - separators - railSpace);
  if (stacked) {
    connectionsWidth = Math.min(available, layout.stackWidth);
    objectsWidth = 0;
  }
  const overflow = Math.max(0, connectionsWidth + objectsWidth - available);
  if (overflow > 0) {
    const connectionsSlack = connectionsVisible
      ? connectionsWidth - LIMITS.connectionsMin
      : 0;
    const objectsSlack = objectsVisible ? objectsWidth - LIMITS.objectsMin : 0;
    const slack = connectionsSlack + objectsSlack;
    connectionsWidth -= slack ? (overflow * connectionsSlack) / slack : 0;
    objectsWidth -= slack ? (overflow * objectsSlack) / slack : 0;
  }
  // Round one track down so rounding can never take space away from the main pane.
  connectionsWidth = Math.floor(connectionsWidth);
  objectsWidth = Math.floor(objectsWidth);
  const editorMax = height - LIMITS.resultsMin - LIMITS.rowSeparator;
  const editorHeight = Math.round(
    clamp(
      ((height - LIMITS.rowSeparator) * layout.editorSize) / 100,
      LIMITS.editorMin,
      editorMax,
    ),
  );
  const historyAvailable = Math.max(0, Math.floor(numberOr(sidebarHeight, 0)) - LIMITS.rowSeparator);
  const historyCollapsedHeight = Math.min(LIMITS.historyHeading, historyAvailable);
  const objectsReserve = stacked ? LIMITS.objectsSectionMin + LIMITS.rowSeparator : 0;
  const historyMaxHeight = Math.max(historyCollapsedHeight, historyAvailable - LIMITS.connectionsSectionMin - objectsReserve);
  const historyResizable = connectionsVisible && historyMaxHeight >= LIMITS.historyExpandedMin;
  const historyExpanded = historyResizable && !layout.historyCollapsed;
  const historyHeight = historyExpanded
    ? Math.round(clamp(layout.historyHeight, LIMITS.historyExpandedMin, historyMaxHeight))
    : historyCollapsedHeight;
  const stackMax = historyAvailable - historyHeight - objectsReserve;
  return {
    stacked,
    stackMax,
    stackHeight: stacked ? Math.min(stackMax, Math.round(layout.stackHeight)) : 0,
    connectionsVisible,
    objectsVisible,
    connectionsWidth,
    objectsWidth,
    connectionsRailWidth,
    objectsRailWidth,
    connectionsMax: Math.max(
      LIMITS.connectionsMin,
      Math.min(
        stacked ? LIMITS.stackMax : LIMITS.connectionsMax,
        width - LIMITS.mainMin - separators - railSpace - objectsWidth,
      ),
    ),
    objectsMax: Math.max(
      LIMITS.objectsMin,
      Math.min(
        LIMITS.objectsMax,
        width - LIMITS.mainMin - separators - railSpace - connectionsWidth,
      ),
    ),
    editorHeight,
    editorMax,
    editorAvailable: height - LIMITS.rowSeparator,
    resultsHeight: height - LIMITS.rowSeparator - editorHeight,
    historyAvailable,
    historyCollapsedHeight,
    historyMaxHeight,
    historyHeight,
    historyResizable,
    historyExpanded,
    mainWidth: width - separators - railSpace - connectionsWidth - objectsWidth,
  };
}

/** Resizable desktop panes. Pointer moves only schedule one render per animation frame. */
export function initWorkspaceLayout({
  storageKey = "db-studio.layout.v1",
} = {}) {
  const ids = [
    "workspaceBody",
    "editorResult",
    "connectionsPane",
    "objectsPane",
    "connectionsRail",
    "objectsRail",
    "editorPane",
    "editorFooter",
    "sidebarSplit",
    "navigationMode",
    "stackSplitter",
    "connectionsSplitter",
    "objectsSplitter",
    "editorSplitter",
    "historySplitter",
    "toggleHistory",
    "historySearchBox",
    "recentQueries",
    "clearHistory",
    "toggleConnections",
    "toggleObjects",
    "resetLayout",
  ];
  const elements = Object.fromEntries(
    ids.map((id) => [id, document.getElementById(id)]),
  );
  if (Object.values(elements).some((element) => !element))
    return { destroy() {} };
  let preferences;
  try {
    preferences = normalizeLayout(JSON.parse(localStorage.getItem(storageKey)));
  } catch {
    preferences = normalizeLayout();
  }
  let hasObjects = false;
  let applied;
  let frame = 0;
  let drag = null;
  let destroyed = false;
  const cleanup = [];
  const rootStyle = document.documentElement.style;
  const sizes = () => [
    elements.workspaceBody.clientWidth,
    elements.editorResult.clientHeight - (elements.editorResult.classList.contains('has-editor-footer') ? elements.editorFooter.offsetHeight : 0),
    elements.sidebarSplit.clientHeight,
    hasObjects,
  ];
  const listen = (element, event, handler, options) => {
    element.addEventListener(event, handler, options);
    cleanup.push(() => element.removeEventListener(event, handler, options));
  };
  const persist = () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(preferences));
    } catch {
      /* Layout still works when storage is unavailable. */
    }
  };
  const setSeparator = (element, min, max, now, visible = true) => {
    element.setAttribute("aria-valuemin", String(Math.round(min)));
    element.setAttribute("aria-valuemax", String(Math.round(max)));
    element.setAttribute("aria-valuenow", String(Math.round(now)));
    element.setAttribute("aria-valuetext", `${Math.round(now)} 像素`);
    element.tabIndex = visible ? 0 : -1;
  };
  const historyPosition = (layout, height) => layout.historyAvailable - height;
  const hasSummary = () => elements.editorResult.classList.contains("sql-summary-only");
  const summaryHeightProperty = "--summary-results-height";
  rootStyle.setProperty("--summary-editor-minimum", `${LIMITS.editorMin + LIMITS.rowSeparator + 37}px`);
  const separatorSizes = (kind) => {
    if (kind === "stack") return [LIMITS.connectionsSectionMin, applied.stackMax, applied.stackHeight];
    if (kind === "connections" && applied.stacked) return [LIMITS.stackMin, applied.connectionsMax, applied.connectionsWidth];
    if (kind === "history") {
      return [
        historyPosition(applied, applied.historyMaxHeight),
        historyPosition(applied, applied.historyCollapsedHeight),
        historyPosition(applied, applied.historyHeight),
      ];
    }
    if (kind === "editor") {
      if (hasSummary()) return [LIMITS.editorMin, applied.editorAvailable, elements.editorPane.getBoundingClientRect().height];
      return [LIMITS.editorMin, applied.editorMax, applied.editorHeight];
    }
    return [LIMITS[`${kind}Min`], applied[`${kind}Max`], applied[`${kind}Width`]];
  };
  const render = () => {
    frame = 0;
    if (destroyed) return;
    applied = calculateWorkspaceLayout(preferences, ...sizes());
    const { stacked } = applied;
    if (elements.navigationMode.value !== preferences.navigationMode) {
      elements.navigationMode.value = preferences.navigationMode;
    }
    // Move the existing tree once on a layout transition. A second tree
    // would duplicate IDs, lose loaded nodes and disrupt keyboard focus.
    const container = stacked ? elements.sidebarSplit : elements.workspaceBody;
    if (elements.objectsPane.parentElement !== container) {
      const before = stacked ? elements.historySplitter : elements.objectsSplitter;
      const focused = elements.objectsPane.contains(document.activeElement) && document.activeElement;
      if (container.moveBefore) container.moveBefore(elements.objectsPane, before);
      else {
        container.insertBefore(elements.objectsPane, before);
        if (focused && applied.objectsVisible) focused.focus({ preventScroll: true });
      }
    }
    document.body.classList.toggle("stacked-navigation", stacked);
    elements.stackSplitter.hidden = !stacked;
    elements.objectsSplitter.hidden = stacked;
    rootStyle.setProperty("--stack-height", `${applied.stackHeight}px`);
    if (stacked) setSeparator(elements.stackSplitter, ...separatorSizes("stack"));
    rootStyle.setProperty(
      "--connections-width",
      `${applied.connectionsWidth}px`,
    );
    rootStyle.setProperty("--objects-width", `${applied.objectsWidth}px`);
    rootStyle.setProperty("--editor-height", `${applied.editorHeight}px`);
    rootStyle.setProperty("--history-height", `${applied.historyHeight}px`);
    elements.toggleHistory.setAttribute("aria-expanded", String(applied.historyExpanded));
    elements.toggleHistory.disabled = !applied.historyResizable;
    elements.historySearchBox.hidden = elements.recentQueries.hidden = elements.clearHistory.hidden = !applied.historyExpanded;
    setSeparator(elements.historySplitter, ...separatorSizes("history"), applied.historyResizable);
    document.body.classList.toggle(
      "hide-connections",
      !applied.connectionsVisible,
    );
    document.body.classList.toggle("hide-objects", !applied.objectsVisible);
    for (const kind of ["connections", "objects"]) {
      const visible = applied[`${kind}Visible`];
      const toggle = elements[kind === "connections" ? "toggleConnections" : "toggleObjects"];
      const pane = elements[`${kind}Pane`];
      const lostFocus = !visible && (pane.contains(document.activeElement) || document.activeElement === elements[`${kind}Splitter`]);
      elements[`${kind}Rail`].hidden = visible;
      pane.inert = !visible;
      rootStyle.setProperty(`--${kind}-track-width`, `${applied[`${kind}Width`] + applied[`${kind}RailWidth`]}px`);
      rootStyle.setProperty(`--${kind}-splitter-width`, `${visible && !(kind === "objects" && stacked) ? LIMITS.columnSeparator : 0}px`);
      toggle.setAttribute("aria-expanded", String(visible));
      if (lostFocus) toggle.focus({ preventScroll: true });
    }
    setSeparator(
      elements.connectionsSplitter,
      ...separatorSizes("connections"),
      applied.connectionsVisible,
    );
    setSeparator(
      elements.objectsSplitter,
      LIMITS.objectsMin,
      applied.objectsMax,
      applied.objectsWidth,
      applied.objectsVisible && !stacked,
    );
    setSeparator(
      elements.editorSplitter,
      ...separatorSizes("editor"),
    );
  };
  const schedule = () => {
    if (!frame && !destroyed) frame = requestAnimationFrame(render);
  };
  const flush = () => {
    if (frame) cancelAnimationFrame(frame);
    render();
  };
  const adjust = (kind, value) => {
    const current = calculateWorkspaceLayout(preferences, ...sizes());
    if (kind === "stack") {
      preferences.stackHeight = clamp(value, LIMITS.connectionsSectionMin, current.stackMax);
    } else if (current.stacked && kind === "connections") {
      preferences.stackWidth = clamp(value, LIMITS.stackMin, current.connectionsMax);
    } else if (kind === "history") {
      const height = current.historyAvailable - value;
      const beforeDrag = drag?.kind === "history" ? drag.preferences : null;
      preferences.historyCollapsed = height <= current.historyCollapsedHeight + 8;
      if (preferences.historyCollapsed) preferences.historyHeight = beforeDrag?.historyHeight ?? preferences.historyHeight;
      else preferences.historyHeight = clamp(height, LIMITS.historyExpandedMin, current.historyMaxHeight);
    } else if (kind === "editor" && hasSummary()) {
      const height = current.editorAvailable - clamp(value, LIMITS.editorMin, current.editorAvailable);
      elements.editorResult.style.setProperty(summaryHeightProperty, `${height}px`);
    } else if (kind === "editor")
      preferences.editorSize =
        (clamp(value, LIMITS.editorMin, current.editorMax) /
          current.editorAvailable) *
        100;
    else {
      // Keep the neighbouring pane stationary while dragging this divider.
      const other = kind === "connections" ? "objects" : "connections";
      if (current[`${other}Visible`])
        preferences[`${other}Width`] = current[`${other}Width`];
      preferences[`${kind}Width`] = clamp(
        value,
        LIMITS[`${kind}Min`],
        current[`${kind}Max`],
      );
    }
    schedule();
  };
  const finishDrag = (cancelled = false) => {
    if (!drag) return;
    const previous = drag;
    drag = null;
    if (cancelled) {
      preferences = previous.preferences;
      if (previous.summaryHeight !== undefined && hasSummary()) {
        if (previous.summaryHeight) elements.editorResult.style.setProperty(summaryHeightProperty, previous.summaryHeight);
        else elements.editorResult.style.removeProperty(summaryHeightProperty);
      }
    }
    previous.element.classList.remove("dragging");
    document.body.classList.remove("resizing");
    document.body.style.removeProperty("cursor");
    if (previous.element.hasPointerCapture?.(previous.pointerId))
      previous.element.releasePointerCapture(previous.pointerId);
    flush();
    if (!cancelled && previous.moved) persist();
  };
  for (const kind of ["connections", "objects", "editor", "history", "stack"]) {
    const element = elements[`${kind}Splitter`];
    const horizontal = ["editor", "history", "stack"].includes(kind);
    if (!["history", "stack"].includes(kind)) element.setAttribute("aria-controls", `${kind}Pane`);
    element.setAttribute(
      "aria-orientation",
      horizontal ? "horizontal" : "vertical",
    );
    const instructions = "拖动或方向键调整，双击重置";
    if (kind === "editor") element.setAttribute("aria-description", instructions);
    else element.title = `${element.getAttribute("aria-label")} · ${instructions}`;
    listen(element, "pointerdown", (event) => {
      if (event.button !== 0 || drag) return;
      flush();
      if (kind === "history" && !applied.historyResizable) return;
      drag = {
        kind,
        element,
        pointerId: event.pointerId,
        start: horizontal ? event.clientY : event.clientX,
        base: separatorSizes(kind)[2],
        preferences: { ...preferences },
        moved: false,
        summaryHeight: kind === "editor" && hasSummary() ? elements.editorResult.style.getPropertyValue(summaryHeightProperty) : undefined,
      };
      element.classList.add("dragging");
      document.body.classList.add("resizing");
      document.body.style.cursor = horizontal ? "row-resize" : "col-resize";
      element.setPointerCapture(event.pointerId);
      element.focus({ preventScroll: true });
      event.preventDefault();
    });
    // Pointer capture routes events to the splitter in modern WebKit. Keep a
    // window fallback as well because native WebKit drag bridges may retarget
    // intermediate events while the pointer crosses a pane boundary.
    const move = (event) => {
      if (drag?.element !== element || drag.pointerId !== event.pointerId)
        return;
      if (kind === "editor" && (drag.summaryHeight !== undefined) !== hasSummary()) {
        finishDrag(true);
        return;
      }
      const offset = (horizontal ? event.clientY : event.clientX) - drag.start;
      if (!drag.moved && offset === 0) return;
      drag.moved = true;
      adjust(kind, drag.base + offset);
    };
    const up = (event) => {
      if (drag?.element !== element || drag.pointerId !== event.pointerId)
        return;
      move(event);
      finishDrag();
    };
    listen(window, "pointermove", move);
    listen(window, "pointerup", up);
    const cancel = (event) => {
      if (drag?.element === element && drag.pointerId === event.pointerId) finishDrag(true);
    };
    listen(element, "pointercancel", cancel);
    listen(element, "lostpointercapture", cancel);
    listen(element, "keydown", (event) => {
      if (event.key === "Escape" && drag) {
        finishDrag(true);
        event.preventDefault();
        return;
      }
      const decrease = horizontal ? "ArrowUp" : "ArrowLeft";
      const increase = horizontal ? "ArrowDown" : "ArrowRight";
      if (![decrease, increase, "Home", "End"].includes(event.key)) return;
      flush();
      if (kind === "history" && !applied.historyResizable) return;
      const [min, max, now] = separatorSizes(kind);
      const collapseHistory = kind === "history" && event.key === increase && applied.historyHeight <= LIMITS.historyExpandedMin;
      const value =
        event.key === "Home"
          ? min
          : event.key === "End" || collapseHistory
            ? max
            : now +
              (event.key === decrease ? -1 : 1) * (event.shiftKey ? 40 : 10);
      adjust(kind, value);
      flush();
      persist();
      event.preventDefault();
    });
    listen(element, "dblclick", () => {
      finishDrag(true);
      if (kind === "editor" && hasSummary()) {
        elements.editorResult.style.removeProperty(summaryHeightProperty);
        flush();
        return;
      }
      const key = kind === "stack" ? "stackHeight" : kind === "connections" && applied.stacked ? "stackWidth"
        : kind === "history" ? "historyHeight" : kind === "editor" ? "editorSize" : `${kind}Width`;
      preferences[key] = DEFAULT_LAYOUT[key];
      if (kind === "history") preferences.historyCollapsed = false;
      flush();
      persist();
    });
  }
  listen(elements.navigationMode, "change", () => {
    finishDrag(true);
    preferences.navigationMode = elements.navigationMode.value;
    if (preferences.navigationMode !== "auto") preferences.objectsCollapsed = preferences.connectionsCollapsed = false;
    flush();
    persist();
  });
  listen(elements.toggleHistory, "click", () => {
    finishDrag(true);
    preferences.historyCollapsed = !preferences.historyCollapsed;
    flush();
    persist();
  });
  const setPaneVisible = (kind, visible) => {
    finishDrag(true);
    flush();
    preferences[`${kind}Collapsed`] = !visible;
    const bothMinimum = LIMITS.mainMin + LIMITS.connectionsMin + LIMITS.objectsMin + 2 * LIMITS.columnSeparator;
    if (visible && elements.workspaceBody.clientWidth < bothMinimum)
      preferences[`${kind === "connections" ? "objects" : "connections"}Collapsed`] = true;
    flush();
    persist();
  };
  for (const button of document.querySelectorAll("[data-hide-pane]")) {
    const kind = button.dataset.hidePane;
    if (!["connections", "objects"].includes(kind)) continue;
    listen(button, "click", () => {
      const toggle = elements[kind === "connections" ? "toggleConnections" : "toggleObjects"];
      setPaneVisible(kind, false);
      toggle.focus({ preventScroll: true });
    });
  }
  for (const kind of ["connections", "objects"]) {
    const toggle =
      elements[kind === "connections" ? "toggleConnections" : "toggleObjects"];
    toggle.setAttribute("aria-controls", `${kind}Pane`);
    listen(toggle, "click", () => {
      flush();
      setPaneVisible(kind, !applied[`${kind}Visible`]);
      if (applied[`${kind}Visible`])
        elements[`${kind}Pane`].querySelector("[data-hide-pane]").focus({ preventScroll: true });
    });
  }
  listen(elements.resetLayout, "click", () => {
    finishDrag(true);
    elements.editorResult.style.removeProperty(summaryHeightProperty);
    preferences = normalizeLayout();
    flush();
    persist();
  });
  const resize = () => {
    // A pane drag changes workspaceBody itself, which also triggers this
    // observer. Do not cancel the active drag or every pointer move would be
    // reverted before the user can reach the target width.
    schedule();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(elements.workspaceBody);
  observer.observe(elements.editorResult);
  observer.observe(elements.sidebarSplit);
  listen(window, "blur", () => finishDrag(true));
  render();
  return {
    setHasObjects(value) {
      if (hasObjects === value) return;
      hasObjects = value;
      flush();
    },
    showPane(kind) {
      if (["connections", "objects"].includes(kind)) setPaneVisible(kind, true);
    },
    destroy() {
      finishDrag(true);
      destroyed = true;
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      cleanup.forEach((remove) => remove());
    },
  };
}
