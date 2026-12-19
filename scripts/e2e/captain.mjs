import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../apps/server/dist/index.js';
import { launch, root, session, shot } from './app.mjs';

const directory = mkdtempSync(join(tmpdir(), 'ock-captain-'));
const repo = join(directory, 'search');
mkdirSync(repo);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'release/search');
git('config', 'user.email', 'test@extendo.local');
git('config', 'user.name', 'Extendo Test');
git('commit', '-q', '--allow-empty', '-m', 'Initial commit');
const initial = git('rev-parse', 'HEAD');
const calls = [];
const anthropicCalls = [];
const release = Promise.withResolvers();
const model = 'local-scripted';
const endpoint = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const input = JSON.parse(raw);
  if (request.url === '/v1/messages') {
    anthropicCalls.push(input);
    response.setHeader('Content-Type', 'text/event-stream');
    const frames = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Read complete.' } },
      { type: 'message_stop' },
    ];
    response.end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
    return;
  }
  if (!input.stream) {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
    return;
  }
  calls.push(input);
  await release.promise;
  response.setHeader('Content-Type', 'text/event-stream');
  const choices = [{ delta: { content: 'Read complete.' }, finish_reason: 'stop' }];
  response.end(`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`);
});
endpoint.listen(0, '127.0.0.1');
await once(endpoint, 'listening');
const url = `http://127.0.0.1:${endpoint.address().port}/v1`;
const server = await startServer({
  dataDir: join(directory, 'workspace'), port: 0, seed: false, webRoot: join(root, 'apps/web/dist'),
  env: { OPENAI_BASE_URL: url, OPENAI_MODEL: model, OPENAI_API_KEY: 'local-fixture-only' },
  fetch: (target, init) => fetch(target === 'https://api.anthropic.com/v1/messages' ? `${url}/messages` : target, init),
  codex: {
    info: () => ({ id: 'codex', name: 'Codex CLI', model: 'CLI default', configured: true, workerOnly: true }),
    test: async () => ({ ok: true, latencyMs: 0 }),
    turn: () => { throw new Error('The regular-thread fixture must not start Codex'); },
  },
});
const browser = await launch();
const { page } = await session(browser);
page.setDefaultTimeout(8000);
const button = (container, name) => container.getByRole('button', { name, exact: true });
const dialog = page.getByRole('dialog');
const header = page.locator('.extendo-chrome-header');
const rows = page.locator('[data-thread-row]');
const state = (value) => header.locator(`[data-state="${value}"]`).first().waitFor();
async function checkSurfaces(value, label) {
  await state(value);
  await page.waitForFunction(({ value, label }) => {
    const row = document.querySelector('[data-thread-row][aria-current="page"]');
    const chip = document.querySelector('.extendo-chrome-runstate');
    const age = chip?.querySelector('.extendo-chrome-elapsed')?.textContent;
    const overview = document.querySelector('[role="tabpanel"]:not([hidden])');
    return age && row?.dataset.state === value && chip?.dataset.state === value && chip.textContent.includes(label)
      && row.textContent.includes(age) && overview?.textContent.includes(label) && overview.textContent.includes(age);
  }, { value, label });
}
try {
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        window.disconnectBoard = () => this.close();
      }
    };
  });
  await page.goto(server.url);
  await button(page.getByRole('main'), 'Open folder').click();
  const path = dialog.getByLabel('Local directory');
  assert(await path.evaluate((node) => node === document.activeElement));
  assert(await button(dialog, 'Open project').isDisabled());
  await path.fill(repo + '/missing');
  await button(dialog, 'Open project').click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await path.inputValue(), repo + '/missing');
  await shot(page, '01-invalid-path');
  await path.fill(repo);
  await button(dialog, 'Open project').click();
  await button(page.getByRole('main'), 'New captain').waitFor();
  await shot(page, '02-empty');
  await button(page.getByRole('main'), 'New thread').click();
  await state('idle');
  assert.equal(server.runtime.workspace.threads()[0]?.role, 'standalone');
  await page.keyboard.press('Control+k');
  await dialog.getByText('New captain', { exact: true }).click();
  const title = dialog.getByLabel('Captain title');
  await title.fill('Improve search');
  await dialog.getByText(/release\/search/).waitFor();
  assert(await button(dialog, 'Create captain').isDisabled());
  await button(dialog, 'Settings → Providers').click();
  await dialog.getByLabel('Provider', { exact: true }).selectOption('openai');
  const provider = dialog.getByRole('button', { name: /OpenAI compatible/ });
  if (await provider.getAttribute('aria-expanded') === 'false') await provider.click();
  await button(dialog, 'Test connection').click();
  await dialog.getByText(/Answered by local-scripted/).waitFor();
  await shot(page, '03-provider');
  await button(dialog, 'Save settings').click();
  await title.waitFor();
  assert.equal(await title.inputValue(), 'Improve search');
  await dialog.getByText(/release\/search/).waitFor();
  assert((await dialog.innerText()).includes(url));
  await shot(page, '04-create');
  git('switch', '-qc', 'other');
  await button(dialog, 'Create captain').click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await title.inputValue(), 'Improve search');
  git('switch', '-q', 'release/search');
  await button(dialog, 'Re-read the branch').click();
  await dialog.getByText(/release\/search/).waitFor();
  let submissions = 0;
  await page.route('**/api/threads', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    submissions++;
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    await route.abort();
  });
  await dialog.locator('button[type="submit"]:enabled').evaluate((node) => { node.click(); node.click(); });
  await state('idle');
  await page.getByText(/No workers yet/).waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Message');
  const { workspace, viewer, sessions, crew } = server.runtime;
  const captain = (await viewer.list()).find(({ role }) => role === 'captain');
  assert.equal(submissions, 1);
  assert.equal(await rows.count(), 2);
  assert.equal(captain.role, 'captain');
  assert.equal(captain.title, 'Improve search');
  assert.equal(captain.branch, 'release/search');
  assert.equal(captain.provider, 'openai');
  assert.equal(captain.model, model);
  assert.equal(captain.cwd, repo);
  assert.deepEqual(captain.crew, []);
  assert.equal(calls.length, 0);
  assert.equal(sessions.lastSeq(captain.sessionId), 1);
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await message.fill('Unsent brief');
  await page.locator('button[aria-label="Send message"]:enabled').waitFor();
  await message.clear();
  await shot(page, '05-idle');
  await page.reload();
  await checkSurfaces('idle', 'Idle');
  await page.getByRole('tab', { name: 'Crew' }).waitFor();
  assert.equal(await page.locator('[aria-current="page"]').getAttribute('data-thread-row'), captain.id);
  console.log('Unseeded creation, lost-response reconciliation and reload:', captain.id, captain.branch, captain.model);

  const selected = rows.filter({ hasText: 'Improve search' });
  await selected.focus();
  const owner = workspace.thread(captain.id);
  const worker = await crew.create(owner, { title: 'Inspect parser', brief: 'Read the project without edits.' });
  await state('working');
  await page.locator(`[data-thread-row="${worker.threadId}"]`).waitFor();
  const issue = workspace.createIssue(workspace.project(captain.projectId), {
    captainId: captain.id, title: 'Which parser?', state: 'needs-you',
  });
  await checkSurfaces('waiting-approval', 'Waiting on you');
  assert.equal(await rows.count(), 3);
  assert.equal(await selected.getAttribute('aria-current'), 'page');
  assert(await selected.evaluate((node) => document.activeElement === node));
  await shot(page, '06-decision');
  await page.evaluate(() => window.disconnectBoard());
  await page.getByText(/Reconnecting… Showing/).waitFor();
  workspace.updateIssue(issue.id, { state: 'done' });
  await checkSurfaces('working', 'Working');
  assert(await selected.evaluate((node) => document.activeElement === node));
  await shot(page, '07-reconnected');
  await page.setViewportSize({ width: 375, height: 812 });
  await button(header, 'Show workspace panel').waitFor();
  await header.locator('.extendo-chrome-reason').click();
  const sheet = page.getByRole('dialog', { name: 'Workspace panel' });
  const steer = sheet.getByLabel('Message Inspect parser');
  await button(sheet, 'Interrupt').click();
  await steer.fill('Keep the draft.');
  await button(sheet, 'Send to worker').click();
  const confirm = page.getByRole('dialog', { name: 'Interrupt the running turn' });
  await confirm.waitFor();
  await page.keyboard.press('Escape');
  await confirm.waitFor({ state: 'detached' });
  assert(await sheet.isVisible());
  assert.equal(await steer.inputValue(), 'Keep the draft.');
  await shot(page, '09-mobile-crew');
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await button(header, 'Show workspace panel').click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  release.resolve();
  await checkSurfaces('done', 'Done');
  await page.locator(`[data-thread-row="${worker.threadId}"][data-state="done"]`).waitFor();
  assert.equal(git('rev-parse', 'HEAD'), initial);
  await shot(page, '08-finished');
  await crew.archive(owner, worker.threadId);
  await page.locator(`[data-thread-row="${worker.threadId}"]`).waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 2);
  assert.equal(await selected.getAttribute('aria-current'), 'page');
  console.log('Real worktree, live insertion, issue, reconnect, no-change settlement and archive:', worker.threadId);

  const standalone = workspace.threads().find(({ role }) => role === 'standalone');
  server.runtime.providerConfig.save('deepseek', { apiKey: 'local-fixture-only', baseUrl: url, model: 'other-local-model' });
  server.runtime.providerConfig.save('anthropic', { apiKey: 'local-fixture-only', model: 'local-anthropic' });
  await page.reload();
  await page.locator(`[data-thread-row="${standalone.id}"]`).click();
  await page.getByRole('button', { name: /^Settings · OpenAI compatible$/ }).click();
  await dialog.getByLabel('Provider', { exact: true }).selectOption('codex');
  await button(dialog, 'Save settings').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(server.runtime.settings().provider, 'codex');
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  const picker = page.locator('.extendo-chrome-picker');
  await composer.fill('Send with the existing API provider');
  await composer.press('Enter');
  await page.getByText('Read complete.', { exact: true }).waitFor();
  assert.equal(calls.at(-1).model, model);
  await picker.getByRole('button', { name: /OpenAI compatible/ }).click();
  const modelMenu = picker.getByRole('menu', { name: 'Model' });
  assert.equal(await modelMenu.getByRole('menuitemradio', { name: /Codex/ }).count(), 0);
  await modelMenu.getByRole('menuitemradio', { name: /DeepSeek/ }).click();
  await composer.fill('Send with the switched API provider');
  await composer.press('Enter');
  await page.getByText('Read complete.', { exact: true }).nth(1).waitFor();
  assert.equal(calls.at(-1).model, 'other-local-model');
  assert.equal(workspace.thread(standalone.id).provider, 'deepseek');
  assert.equal(server.runtime.settings().provider, 'codex');
  await shot(page, '10-chat-after-saving-codex-default');
  await picker.getByRole('button', { name: /DeepSeek/ }).click();
  await modelMenu.getByRole('menuitemradio', { name: /OpenAI compatible/ }).click();
  await button(page, 'New captain').first().click();
  await dialog.getByText('Codex CLI · CLI default', { exact: true }).waitFor();
  console.log('Saving the Codex default leaves a regular API thread usable and keeps its model picker.');
  await button(dialog, 'Settings → Providers').click();
  await dialog.getByLabel('Provider', { exact: true }).selectOption('anthropic');
  await button(dialog, 'Save settings').click();
  await dialog.getByText('Anthropic · local-anthropic', { exact: false }).waitFor();
  await button(dialog, 'Cancel').click();
  await dialog.waitFor({ state: 'hidden' });
  await composer.fill('Send with Anthropic after leaving captain setup');
  await composer.press('Enter');
  await page.getByText('Read complete.', { exact: true }).nth(2).waitFor();
  assert.equal(anthropicCalls.length, 1, 'the stale OpenAI override must not receive the message');
  assert.equal(anthropicCalls[0].model, 'local-anthropic');
  assert.equal(anthropicCalls[0].messages.at(-1).content[0].text, 'Send with Anthropic after leaving captain setup');
  assert.equal(workspace.thread(standalone.id).provider, 'anthropic');
  await picker.getByRole('button', { name: /Anthropic.*local-anthropic/ }).click();
  assert.equal(await modelMenu.getByRole('menuitemradio', { name: /Anthropic/ }).getAttribute('aria-checked'), 'true');
  await shot(page, '11-chat-after-captain-settings');
  console.log('Saving Anthropic from captain setup replaces the stale regular-thread override.');
} catch (error) {
  await shot(page, 'failure');
  throw error;
} finally {
  release.resolve();
  await browser.close();
  await server.close();
  endpoint.close();
  rmSync(directory, { recursive: true, force: true });
}
