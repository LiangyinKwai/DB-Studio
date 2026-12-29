/** Exercise the same menu users see instead of setting the hidden data source. */
export async function chooseAppSelect(select, value) {
  const info = await select.evaluate((node, value) => ({ id: node.nextElementSibling.dataset.selectId, label: [...node.options].find(option => option.value === String(value))?.label }), value);
  const page = select.page();
  await page.locator(`.app-select-trigger[data-select-id=${JSON.stringify(info.id)}]`).click();
  const panel = page.locator('.app-select-panel');
  if (!info.label) {
    // Wide mappings share options between rows. Only the open menu has
    // the complete list. Match the actual value even for a decorated label.
    info.label = await panel.getByRole('option').evaluateAll((rows, value) =>
      rows.find(row => row.dataset.value === String(value))?.title, value);
  }
  if (!info.label) throw new Error(`Missing select option: ${value}`);
  await panel.locator('input').fill(info.label);
  await panel.getByRole('option', { name: info.label, exact: true }).click();
}
