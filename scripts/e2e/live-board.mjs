import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../../apps/server/dist/index.js';
import { launch, root, session, shot } from './app.mjs';

const title = 'Release captain';
const workerTitle = 'Fixture test worker';
const initial = 'Write verified and run the repository test.';
const followup = 'Run the repository test again.';
const proposeLanding = 'Propose landing the exact worker revision.';
const firstReport = 'The fixture passed in my worktree.';
const secondReport = 'The follow-up command was denied.';
const command = 'pnpm test';
const model = 'fixture-board';
const directory = mkdtempSync(join(tmpdir(), 'ock-live-board-'));
const repo = join(directory, 'checkout');
mkdirSync(repo);
writeFileSync(join(repo, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node verify.mjs' } }));
writeFileSync(join(repo, 'verify.mjs'), "import { readFileSync } from 'node:fs';\nif (readFileSync('notes.txt', 'utf8') !== 'verified\\n') process.exit(1);\nconsole.log('FIXTURE PASS');\n");
writeFileSync(join(repo, 'notes.txt'), 'original\n');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Ock fixture');
git('config', 'user.email', 'fixture@example.test');
git('add', 'package.json', 'verify.mjs', 'notes.txt');
git('commit', '-qm', 'Start fixture');
const fork = git('rev-parse', 'HEAD');
let landing;
const tool = (name, input) => ({ tool_calls: [{ index: 0, id: `call-${name}`, function: { name, arguments: JSON.stringify(input) } }] });
const provider = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const { messages } = JSON.parse(raw);
  const prompt = messages.findLast(({ role }) => role === 'user')?.content;
  const last = messages.at(-1);
  let delta;
  if (prompt === 'Delegate the local test.' && last.role === 'user') {
    delta = tool('crew.create', { title: workerTitle, brief: initial, base: 'main' });
  } else if (prompt === proposeLanding && landing && last.role === 'user') {
    delta = tool('crew.land', landing);
  } else if (prompt === initial && last.role === 'user') {
    delta = tool('write', { path: 'notes.txt', content: 'verified\n' });
  } else if ((prompt === initial && last.tool_call_id === 'call-write') || (prompt === followup && last.role === 'user')) {
    delta = tool('shell', { command, timeoutMs: 20_000 });
  } else if (last.tool_call_id === 'call-shell') {
    delta = { content: JSON.parse(last.content)?.exitCode === 0 ? firstReport : secondReport };
  } else {
    delta = { content: prompt === 'Another project only.' ? 'UNRELATED REPLY' : 'I read the crew receipt.' };
  }
  response.setHeader('Content-Type', 'text/event-stream');
  const choices = [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }];
  response.end(`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`);
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const local = await startServer({
  dataDir: join(directory, 'state'), port: 0, seed: false, webRoot: join(root, 'apps/web/dist'),
  env: { OPENAI_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`, OPENAI_MODEL: model, OPENAI_API_KEY: 'test-fixture-only' },
});
const { agent, crew, sessions, workspace } = local.runtime;

async function post(path, input, method = 'POST') {
  const response = await fetch(local.url + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
}

async function until(read, label) {
  const end = Date.now() + 10_000;
  do {
    const value = read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}`);
}

const browser = await launch();
const { page } = await session(browser);
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const history = page.getByRole('region', { name: 'Message history' });
const dialog = page.getByRole('dialog');
const composer = page.getByRole('textbox', { name: 'Message', exact: true });
const rows = page.locator('[data-thread-row]');
const row = (id) => page.locator(`[data-thread-row="${id}"]`);
const report = () => history.getByRole('article', { name: `Crew report · ${workerTitle}`, exact: true });
const approval = () => page.getByRole('region', { name: `Test approval for ${workerTitle}` });
page.setDefaultTimeout(10_000);
try {
  await post('/api/settings', { provider: 'openai', model }, 'PUT');
  await page.addInitScript(() => {
    let online = true;
    let current;
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        current = this;
        if (!online) this.addEventListener('open', () => this.close(4001, 'Fixture offline'), { once: true });
      }
    };
    window.boardOnline = (value) => {
      online = value;
      if (!online) current?.close(4001, 'Fixture offline');
    };
  });
  await page.goto(local.url);
  await button(page.getByRole('main'), 'Open folder').click();
  await dialog.getByLabel('Local directory').fill(repo);
  await button(dialog, 'Open project').click();
  await button(page.getByRole('main'), 'New captain').click();
  await dialog.getByLabel('Captain title').fill(title);
  await button(dialog, 'Create captain').click();
  const captain = await until(() => workspace.threads().find((thread) => thread.title === title), 'the captain created in the UI');
  assert.equal(sessions.lastSeq(captain.sessionId), 1);
  await composer.fill('Delegate the local test.');
  await button(page, 'Send message').click();
  const brief = history.getByRole('article', { name: 'You', exact: true });
  await brief.getByText('You', { exact: true }).waitFor();
  await history.getByLabel('Proposed tool arguments').filter({ hasText: workerTitle }).waitFor();
  await history.getByRole('button', { name: /^Allow(?: once)?$/ }).click();
  const worker = await until(() => workspace.workersOf(captain.id)[0], 'new worker');
  await row(worker.id).waitFor();
  await approval().waitFor();
  assert.equal(await row(captain.id).getAttribute('aria-current'), 'page');
  assert.equal(await rows.count(), 2);
  assert.match(await approval().innerText(), /pnpm test/);
  assert((await approval().innerText()).includes(worker.worktree));
  assert.equal(await button(approval(), 'Always').count(), 0);
  await shot(page, '01-captain-live-approval');

  const draft = 'Unsent captain draft';
  await composer.fill(draft);
  await row(worker.id).click();
  const authored = history.getByRole('article', { name: 'Captain', exact: true });
  await authored.getByText('Captain', { exact: true }).waitFor();
  assert((await authored.innerText()).includes(initial));
  await history.getByText('Working directory:', { exact: false }).first().waitFor();
  await history.getByRole('button', { name: 'Allow once' }).and(history.locator('button:enabled')).waitFor();
  assert.equal(await button(history, 'Always').count(), 0);
  await shot(page, '02-worker-authorship');
  await row(captain.id).click();
  assert.equal(await composer.inputValue(), draft);
  await page.getByRole('tab', { name: 'Crew' }).click();
  await approval().waitFor();

  const other = join(directory, 'other');
  mkdirSync(other);
  const otherProject = workspace.openProject(other);
  const unrelated = workspace.createThread(sessions, otherProject, { title: workerTitle, provider: 'openai', model });
  await agent.start(unrelated.sessionId, 'Another project only.', { provider: 'openai', model, author: 'person' }).done;
  assert.equal(await row(unrelated.id).count(), 0);

  const first = agent.approvals(worker.sessionId)[0];
  assert.equal(first.call.input.command, command);
  await page.evaluate(() => window.boardOnline(false));
  await page.getByText(/Reconnecting/).first().waitFor();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some((node) =>
    node.textContent === 'Allow once' && node.disabled,
  ));
  await shot(page, '03-reconnecting');
  assert(agent.answer(worker.sessionId, first.requestId, 'allow'));
  await until(() => sessions.replay(captain.sessionId).find((event) => event.type === 'crew/wake' && event.data.report === firstReport), 'report while offline');
  await post(`/api/crew/${encodeURIComponent(worker.id)}/steer`, { text: followup, mode: 'queue' });
  const second = await until(() => agent.approvals(worker.sessionId)[0], 'approval while offline');
  assert.notEqual(second.requestId, first.requestId);
  assert.equal(readFileSync(join(worker.worktree, 'notes.txt'), 'utf8'), 'verified\n');
  assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'original\n');
  assert.equal(git('rev-parse', 'HEAD'), fork);
  const workerHead = git('rev-parse', worker.branch);
  assert.notEqual(workerHead, fork);
  assert.equal(await report().count(), 0);
  await page.evaluate(() => window.boardOnline(true));
  await report().getByText(firstReport).waitFor();
  await history.getByRole('article', { name: 'System', exact: true }).getByText('System', { exact: true }).first().waitFor();
  assert.equal(await report().count(), 1);
  await button(approval(), 'Deny').click();
  await report().getByText(secondReport).waitFor();
  assert.equal(await report().count(), 2);
  assert.equal(await approval().count(), 0);
  assert.equal(await history.getByText('UNRELATED REPLY').count(), 0);
  const shell = sessions.replay(worker.sessionId).flatMap((event) =>
    event.type === 'tool/result' && event.data.result.name === 'shell' ? [event.data.result] : [],
  );
  assert.equal(shell.length, 2);
  assert.equal(shell[0].output.command, command);
  assert.equal(shell[0].output.cwd, worker.worktree);
  assert.equal(shell[0].output.exitCode, 0);
  assert.match(shell[0].output.stdout, /FIXTURE PASS/);
  assert.equal(shell[1].approval, 'denied');
  const receipt = page.getByRole('button', { name: new RegExp(`${workerTitle} returned`) });
  await receipt.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.querySelector('div[dir="auto"]')?.textContent), secondReport);
  assert.equal(await rows.count(), 2);
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await row(captain.id).getAttribute('aria-current'), 'page');
  await shot(page, '04-reconnected-receipt');

  await row(worker.id).click();
  await history.getByRole('article', { name: 'You', exact: true }).getByText(followup).waitFor();
  await row(captain.id).click();
  landing = { threadId: worker.id, expectedHead: workerHead, target: 'main' };
  await composer.fill(proposeLanding);
  await button(page, 'Send message').click();
  const openReview = button(history, 'Open review');
  await openReview.waitFor();
  assert.equal(await history.getByRole('button', { name: /^Allow(?: once)?$/ }).count(), 0);
  await openReview.click();
  const crewPanel = page.getByRole('tabpanel', { name: 'Crew' });
  const allowLanding = button(crewPanel, 'Allow landing once');
  await allowLanding.and(crewPanel.locator('button:enabled')).waitFor();
  await shot(page, '05-open-landing-review');
  await button(crewPanel, 'Deny landing').click();
  await until(() => sessions.replay(captain.sessionId).find((event) =>
    event.type === 'tool/result' && event.data.result.name === 'crew.land' && event.data.result.approval === 'denied',
  ), 'landing denied from the reviewed row');
  assert.equal(git('rev-parse', 'HEAD'), fork);
  await crew.archive(workspace.thread(captain.id), worker.id);
  await row(worker.id).waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 1);
  assert.equal(await report().count(), 2);
  await button(page, 'Close inspector').click();
  await page.setViewportSize({ width: 375, height: 844 });
  await receipt.waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(page, '06-captain-phone-receipt');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await shot(page, '07-captain-phone-light');
  console.log(`Live board, reconnect, authorship and exact one-shot approval: ${captain.id} / ${worker.id}`);
  console.log(`Real test exit ${shell[0].output.exitCode}, stdout FIXTURE PASS; worker ${workerHead}; target unchanged at ${fork}.`);
} catch (error) {
  await shot(page, 'failure');
  throw error;
} finally {
  await browser.close();
  await local.close();
  provider.close();
  rmSync(directory, { recursive: true, force: true });
}
