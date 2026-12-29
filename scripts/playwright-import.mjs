const moduleName = process.env.DB_STUDIO_PLAYWRIGHT_MODULE || "playwright";
export const { chromium, webkit } = await import(moduleName);

// Exercise the same renderer and native bridge with either desktop engine.
export function launchDatabaseBrowser() {
  return process.env.KEYBAY_BROWSER === 'webkit'
    ? webkit.launch({ headless: true })
    : chromium.launch({ headless: true, executablePath: process.env.DB_STUDIO_CHROME || undefined });
}

// WebKit innerText appends a newline for the final block. For short SQL
// fixtures check CodeMirror's actual lines as well as the saved draft.
export function editorText(editor) {
  return editor.locator('.cm-line').evaluateAll(lines => lines.map(line => line.textContent).join('\n'));
}

export async function waitForEditorDraft(page, expected) {
  await page.waitForFunction(text => {
    const key = 'db-studio.workspace-tabs.v2';
    const active = localStorage.getItem(key + '.active');
    const tabs = JSON.parse(localStorage.getItem(key) || '[]');
    return tabs.find(tab => tab.id === active)?.sql === text;
  }, expected);
}

export async function undoRepair(page, original) {
  // Closing the native dialog restores focus before editor reactivation.
  await page.locator('#sqlEditor .cm-content:focus').waitFor();
  await page.keyboard.press('ControlOrMeta+z');
  await page.waitForFunction(text => Array.from(document.querySelectorAll('#sqlEditor .cm-content .cm-line'),
    line => line.textContent).join('\n') === text, original);
  await waitForEditorDraft(page, original);
}

export async function revealObject(locator) {
  await locator.waitFor({ state: "attached" });
  const disclosure = locator.locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' tree-category ')][1]").locator(":scope > .category-summary [data-tree-toggle]");
  if (await disclosure.count() && await disclosure.getAttribute("aria-expanded") === "false") await disclosure.click();
}

export async function setTabReadOnly(page, readOnly) {
  await page.locator(".query-tab.active .tab-select").click({ button: "right" });
  const toggle = page.locator("#tabReadOnly");
  if (await toggle.getAttribute("aria-checked") !== String(readOnly)) await toggle.click();
  else await page.keyboard.press("Escape");
}

export async function selectPostgresTarget(page, database, schema) {
  await page.locator('#querySchema').click();
  const list = page.locator('#querySchemaList');
  const databaseOption = list.getByRole('option', { name: database, exact: true });
  const schemaStep = page.locator('#querySchemaBack:visible');
  await databaseOption.or(schemaStep).first().waitFor();
  if (await schemaStep.isHidden()) await databaseOption.click();
  await list.getByRole('option', { name: schema, exact: true }).click();
}
