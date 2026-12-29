import assert from 'node:assert/strict';
import { chooseAppSelect } from '../app-select-driver.mjs';

export async function configureDockerModel(page, snap = () => {}) {
  const model = process.env.KEYBAY_DOCKER_MODEL;
  assert.ok(model, 'Set KEYBAY_DOCKER_MODEL to an installed local Docker model');
  const settings = page.locator('.ai-settings');
  await page.locator('#aiSettings').click();
  await settings.locator('[data-enabled]').check();
  await settings.locator('[data-preset="docker"]').click();
  const installed = settings.locator('[data-installed]');
  await page.waitForFunction(() => !document.querySelector('[data-refresh]').disabled);
  const names = await installed.locator('option').evaluateAll(items => items.map(node => node.value));
  assert.ok(names.includes(model), 'Model is not in Docker Desktop Model Runner');
  if (await installed.inputValue() !== model) await chooseAppSelect(installed, model);
  assert.equal(await settings.locator('[data-model]').inputValue(), model);
  await settings.locator('[data-test]').click();
  await settings.locator('[data-status][data-tone=success]').waitFor({ timeout: 70000 });
  await snap('settings');
  await settings.locator('[data-save]').click();
  await settings.waitFor({ state: 'detached' });
}
