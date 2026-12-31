import { createElement, ChevronRight, FilePlus2, FolderOpen, Folders, History, Keyboard, PanelsTopLeft,
  Search, Cable, Command, Save, Terminal, AlignLeft } from "lucide";
import { version } from "../package.json";
import { connectionEndpoint, driverName, defaultPort } from "./database-drivers.js";

const glyph = (icon, size = 16) => createElement(icon, {
  width: size, height: size, "aria-hidden": true, "stroke-width": 1.7,
});

export function createWorkspaceStart({ refs, driverIcon, openNewConnection, selectConnection, openHistory }) {
  const { startActions, addQueryTab, queryTabs } = refs;
  refs.navigationMode.parentElement.prepend(glyph(PanelsTopLeft, 16));
  refs.startSelectConnection.prepend(glyph(Cable));
  refs.startSelectConnection.addEventListener("click", selectConnection);
  refs.startHistory.prepend(glyph(History));
  refs.startHistory.addEventListener("click", openHistory);
  for (const [button, symbol, target] of [
    [refs.startOpenFile, FolderOpen, refs.importSql],
    [refs.startManageGroups, Folders, refs.manageConnectionGroups],
    [refs.startFindObject, Search, refs.openObjectQuick],
    [refs.startCommands, Command, refs.openCommands],
    [refs.startShortcuts, Keyboard, refs.showShortcuts],
  ]) {
    button.prepend(glyph(symbol));
    button.addEventListener("click", () => target.click());
  }
  for (const [button, symbol] of [[refs.importSql, FolderOpen], [refs.saveSql, Save], [refs.formatQuery, AlignLeft]]) {
    button.prepend(glyph(symbol, 15));
  }
  const queryIcon = glyph(FilePlus2);
  const consoleIcon = glyph(Terminal);
  refs.welcomeQuery.prepend(queryIcon, consoleIcon);
  const appIcon = document.querySelector(".brand-icon").cloneNode();
  appIcon.className = "start-app-icon";

  // Keep the launch list in sync with the drivers supported by the connection dialog.
  for (const option of refs.connectionDriverMenu.querySelectorAll("[data-driver]")) {
    const driver = option.dataset.driver;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "start-driver";
    button.dataset.driver = driver;
    const label = document.createElement("strong");
    label.textContent = driverName({ driver });
    const detail = document.createElement("small");
    detail.textContent = driver === "sqlite" ? "本地文件" : "端口 " + defaultPort(driver);
    button.innerHTML = driverIcon(driver);
    button.append(label, detail, glyph(ChevronRight, 15));
    button.addEventListener("click", () => openNewConnection(driver));
    refs.startDrivers.append(button);
  }

  return {
    render(visible, profile, connected) {
      refs.workspaceStart.hidden = !visible;
      // Use the same new-tab button in the launcher and in the tab strip.
      if (!visible) {
        if (addQueryTab.parentElement === startActions) queryTabs.after(addQueryTab);
        return;
      }
      if (addQueryTab.parentElement !== startActions) startActions.prepend(addQueryTab);
      const redis = profile?.driver === "redis";
      queryIcon.style.display = redis ? "none" : "";
      consoleIcon.style.display = redis ? "" : "none";
      refs.startOpenFile.hidden = redis;
      refs.startManageGroups.hidden = Boolean(profile) || refs.startSelectConnection.hidden;
      refs.startHistory.hidden = !profile || refs.historySearch.disabled;
      refs.startFindObject.hidden = !connected;
      refs.startConnections.hidden = Boolean(profile);
      if (profile) {
        const driver = profile.provider || profile.driver;
        refs.startIcon.dataset.driver = driver;
        refs.startIcon.innerHTML = driverIcon(driver);
        refs.startTitle.textContent = profile.name;
        refs.startDetail.textContent = driverName(profile) + " · " + connectionEndpoint(profile);
      } else {
        refs.startIcon.replaceChildren(appIcon);
        refs.startTitle.textContent = "Keybay";
        refs.startDetail.textContent = "版本 " + version;
      }
      refs.startDetail.title = refs.startDetail.textContent;
    },
  };
}
