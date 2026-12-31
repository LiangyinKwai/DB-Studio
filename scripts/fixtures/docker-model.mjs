import assert from 'node:assert/strict';
import { chooseAppSelect } from '../app-select-driver.mjs';

export async function configureDockerModel(page, snap = () => {}) {
  const requested = process.env.KEYBAY_DOCKER_MODEL;
  assert.ok(requested, 'Set KEYBAY_DOCKER_MODEL to an installed local Docker model');
  const settings = page.locator('.ai-settings');
  await page.locator('#aiSettings').click();
  await settings.locator('[data-enabled]').check();
  await settings.locator('[data-preset="docker"]').click();
  const installed = settings.locator('[data-installed]');
  await page.waitForFunction(() => !document.querySelector('[data-refresh]').disabled);
  const names = await installed.locator('option').evaluateAll(items => items.map(node => node.value));
  // Model Runner may return a full Docker Hub reference for the short
  // ai/<name>:<tag> used by "docker model pull". Keep the exact tag.
  const model = names.includes(requested) ? requested : names.find(name =>
    requested.startsWith('ai/') && name === 'docker.io/' + requested);
  assert.ok(model, 'Model is not in Docker Desktop Model Runner');
  if (await installed.inputValue() !== model) await chooseAppSelect(installed, model);
  assert.equal(await settings.locator('[data-model]').inputValue(), model);
  await settings.locator('[data-test]').click();
  await settings.locator('[data-status][data-tone=success]').waitFor({ timeout: 70000 });
  await snap('settings');
  await settings.locator('[data-save]').click();
  await settings.waitFor({ state: 'detached' });
}
