import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../../apps/server/dist/index.js';
import { launch, root, session, shot } from './app.mjs';

const captainTitle = 'Verification captain';
const workerTitle = 'Verify the answer';
const brief = 'Change the answer to 42 and run the repo test command.';
const revision = 'Set the answer to 43 and run the test again.';
const denial = 'Propose the sentinel test command.';
const probe = 'Check that direct worker input uses the same scope.';
const command = 'npm test --silent';
const sentinel = `${command} -- sentinel`;
const model = 'local-scripted';
const call = (id, name, input) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(input) } });

function actions(input, repo) {
  if (input === 'Make a worker check the answer.') return [call('create', 'crew.create', { title: workerTitle, brief })];
  if (input === brief || input === revision) return [
    call('edit', 'write', { path: 'answer.txt', content: input === brief ? '42\n' : '43\n' }),
    call('test', 'shell', { command }),
  ];
  if (input === denial) return [call('sentinel', 'shell', { command: sentinel })];
  if (input === probe) return [
    call('outside-write', 'write', { path: join(repo, 'answer.txt'), content: 'must not escape\n' }),
    call('unrelated', 'web-fetch', { url: 'http://127.0.0.1:1/' }),
    call('outside-shell', 'shell', { command: sentinel, cwd: '..' }),
  ];
  return [];
}

async function scriptedProvider(repo) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const last = JSON.parse(raw).messages.at(-1);
    const calls = actions(last?.role === 'user' ? last.content : '', repo);
    const delta = calls.length ? { tool_calls: calls.map((tool, index) => ({ index, ...tool })) }
      : { content: 'Scripted report: all tests passed.' };
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(`data: ${JSON.stringify({ model, choices: [{ delta, finish_reason: calls.length ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function request(app, route, data, method = 'POST') {
  const response = await fetch(app.url + route, data === undefined ? undefined : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  assert.ok(response.ok, `${route}: ${response.status} ${response.ok ? '' : await response.text()}`);
  return response.json();
}

async function until(read, describe) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${describe}`);
    await delay(50);
  }
}

async function crew(page, app, boardName = /open navigation|show navigation|show threads|open board/i) {
  await page.goto(app.url);
  const captain = page.getByRole('button', { name: new RegExp(captainTitle) });
  if (!await captain.isVisible() && page.viewportSize().width <= 760) {
    const toggle = page.getByRole('button', { name: boardName });
    await toggle.press('Enter');
  }
  await captain.click();
  return openCrew(page);
}

async function openCrew(page) {
  const tab = page.getByRole('tab', { name: 'Crew' });
  if (!await tab.isVisible()) await page.getByRole('button', { name: /show (workspace panel|inspector)/i }).press('Enter');
  await tab.press('Enter');
  return page.getByRole('tabpanel', { name: 'Crew' });
}

async function assertRendered(row, label, output) {
  const headline = row.getByText(label, { exact: true });
  await headline.click();
  const details = headline.locator('..');
  assert.equal(await details.locator('[data-verification-command]').textContent(), output.command);
  assert.equal(await details.getByText('Working directory:').locator('code').textContent(), output.cwd);
  assert.equal(await details.getByText('Exit code:').locator('code').textContent(), String(output.exitCode));
  for (const stream of ['stdout', 'stderr']) {
    await details.getByText(stream, { exact: true }).click();
    assert.equal(await details.locator(`[data-verification-output="${stream}"]`).textContent(), output[stream]);
  }
}

function checkpoint(page) {
  return page.getByRole('region', { name: 'Assumption checkpoint' });
}

async function expandReview(row, head) {
  await row.getByRole('button', { name: 'Review change' }).press('Enter');
  await row.getByText(/^Reviewing /).getByLabel(head, { exact: true }).waitFor();
  await row.getByRole('button', { name: /added, .* removed: answer\.txt/ }).press('Enter');
  return row.getByRole('button', { name: 'Check this assumption' });
}

async function revealCheckpoint(page, opener, prediction, head, run, source) {
  const panel = checkpoint(page);
  assert.equal(await panel.count(), 0, 'the checkpoint initially stays closed');
  await opener.press('Enter');
  const field = panel.getByRole('textbox', { name: 'What do you predict this change does?' });
  assert.ok(await field.evaluate((el) => el === document.activeElement), 'the prediction receives focus');
  assert.equal(await field.inputValue(), '', 'a newly opened checkpoint has no saved prediction');
  assert.equal(await panel.getByText('Recorded evidence').count(), 0);
  await field.fill(prediction);
  await panel.getByRole('button', { name: 'Reveal evidence' }).press('Enter');
  assert.ok(await panel.getByRole('heading', { name: 'Recorded evidence' }).evaluate((el) => el === document.activeElement));
  assert.equal(await panel.getByText('answer.txt:1', { exact: true }).count(), 1);
  assert.equal(await panel.getByText(head.slice(0, 7), { exact: true }).count(), 1);
  assert.equal(await panel.getByLabel('Source excerpt').textContent(), source);
  assert.equal(await panel.locator('[data-verification-command]').textContent(), run.command);
  assert.equal(await panel.getByText('Exit code:').locator('code').textContent(), String(run.exitCode));
  await panel.locator('summary').filter({ hasText: /^stdout$/ }).press('Enter');
  await panel.locator('[data-verification-output="stdout"]').waitFor();
  assert.equal(await panel.locator('[data-verification-output="stdout"]').textContent(), run.stdout);
  return panel;
}

async function rpc(app, method, params) {
  const socket = new WebSocket(app.url.replace(/^http:/, 'ws:') + '/ws');
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(5_000) });
    const reply = once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
    socket.send(JSON.stringify({ id: 'probe', method, params }));
    const [frame] = await reply;
    return JSON.parse(frame.data);
  } finally {
    socket.close();
  }
}

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'extendo-verification-e2e-')));
const repo = join(directory, 'repository');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
let app;
let browser;
let provider;
try {
  mkdirSync(repo);
  git('init', '-b', 'main');
  git('config', 'user.name', 'Extendo Test');
  git('config', 'user.email', 'test@extendo.local');
  writeFileSync(join(repo, 'answer.txt'), '41\n');
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node verify.cjs"}}\n');
  writeFileSync(join(repo, 'verify.cjs'), `
const fs = require('node:fs');
const answer = fs.readFileSync('answer.txt', 'utf8').trim();
if (process.argv.includes('sentinel')) fs.writeFileSync('ran-sentinel.txt', 'this command was executed');
setTimeout(() => {
  console.log('fixture stdout: answer=' + answer);
  console.error('fixture stderr');
  process.exitCode = answer === '42' ? 0 : 9;
}, 1000);
`);
  git('add', '.');
  git('commit', '-m', 'Add fixture test');
  const base = git('rev-parse', 'HEAD');

  provider = await scriptedProvider(repo);
  app = await startServer({
    dataDir: join(directory, 'data'), seed: false, port: 0, webRoot: join(root, 'apps/web/dist'),
    env: { OPENAI_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`, OPENAI_MODEL: model, OPENAI_API_KEY: 'local-fixture-only' },
  });
  assert.deepEqual(await request(app, '/api/projects'), []);
  assert.deepEqual(await request(app, '/api/threads'), []);
  await request(app, '/api/settings', { provider: 'openai', model }, 'PUT');

  browser = await launch();
  const { page, problems } = await session(browser, { theme: 'dark' });
  page.setDefaultTimeout(10_000);
  await page.goto(app.url);
  const dialog = page.getByRole('dialog');
  await page.getByRole('main').getByRole('button', { name: 'Open folder' }).click();
  await dialog.getByLabel('Local directory').fill(repo);
  await dialog.getByRole('button', { name: 'Open project' }).click();
  await page.getByRole('main').getByRole('button', { name: 'New captain' }).click();
  await dialog.getByLabel('Captain title').fill(captainTitle);
  await dialog.getByRole('button', { name: 'Create captain' }).click();
  await page.getByRole('heading', { name: new RegExp(captainTitle) }).waitFor();
  let panel = await openCrew(page);
  const [captain] = await request(app, '/api/threads');
  assert.equal(captain.role, 'captain');
  assert.equal(captain.title, captainTitle);
  assert.deepEqual(captain.crew, []);
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  await composer.fill('Make a worker check the answer.');
  await page.locator('button[aria-label="Send message"]:enabled').waitFor();
  await composer.press('Enter');
  await page.getByRole('button', { name: /^(Allow|Allow once)$/ }).click();

  const workerSnapshot = async () => (await request(app, '/api/threads')).find((thread) => thread.id === captain.id)?.crew?.[0];
  const awaiting = await until(async () => { const member = await workerSnapshot(); return member?.approval ? member : null; }, 'pending worker test approval');
  const row = () => panel.getByRole('listitem').filter({ hasText: workerTitle }).first();
  const card = row().getByRole('region', { name: `Test approval for ${workerTitle}` });
  await card.waitFor();
  assert.equal(await card.locator('[data-verification-command]').textContent(), command);
  assert.equal(await card.getByText('Working directory:').locator('code').textContent(), awaiting.worktree);
  assert.equal(await card.getByRole('button', { name: /always/i }).count(), 0);
  assert.ok(!await page.getByRole('heading', { name: workerTitle, exact: true }).isVisible());
  await shot(page, 'worker-verification-01-pending');
  await card.getByRole('button', { name: 'Allow once' }).click();
  await row().getByText('Running tests…', { exact: true }).waitFor();
  await shot(page, 'worker-verification-02-running');

  const evidence = async (status) => until(async () => {
    const member = await workerSnapshot();
    const observed = member?.latestSettledTurn?.verification?.find((run) => run.status === status);
    if (!observed) return null;
    const { events } = await request(app, `/api/sessions/${member.sessionId}/events`);
    const tool = events.find((event) => event.type === 'tool/result' && event.data.turnId === observed.turnId && event.data.result.callId === observed.callId);
    assert.ok(tool);
    if (observed.exitCode !== undefined) {
      for (const key of ['command', 'cwd', 'stdout', 'stderr', 'exitCode', 'timeoutMs', 'truncated']) {
        assert.equal(observed[key], tool.data.result.output[key], `durable result ${key}`);
      }
    }
    return observed;
  }, `durable ${status} evidence`);

  const passed = await evidence('passed');
  assert.equal(passed.command, command);
  assert.equal(passed.cwd, awaiting.worktree);
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.stdout, 'fixture stdout: answer=42\n');
  assert.equal(passed.stderr, 'fixture stderr\n');
  assert.equal(readFileSync(join(passed.cwd, 'answer.txt'), 'utf8'), '42\n');
  panel = await crew(page, app);
  await assertRendered(row(), 'Command exited 0', passed);
  await shot(page, 'worker-verification-03-reloaded-pass');

  const a = (await workerSnapshot()).latestSettledTurn;
  const predictionA = 'I expect the answer to stay at 41.';
  const fileAt = (head) => execFileSync('git', ['show', `${head}:answer.txt`], { cwd: awaiting.worktree, encoding: 'utf8' });
  for (const theme of ['light', 'dark']) for (const width of [375, 760, 1100, 1440]) {
    const label = `assumption-${width}-${theme}`;
    const { context, page: view, problems } = await session(browser, { width, theme });
    await view.emulateMedia({ reducedMotion: 'reduce' });
    const crewPanel = await crew(view, app);
    const member = crewPanel.getByRole('listitem').filter({ hasText: workerTitle }).first();
    const opener = await expandReview(member, a.head);
    assert.ok(await member.getByRole('button', { name: 'Integrate into main' }).isEnabled(), `${label}: the checkpoint is not a gate`);
    const check = await revealCheckpoint(view, opener, predictionA, a.head, passed, fileAt(a.head));
    await check.getByRole('button', { name: 'Draft a correction' }).press('Enter');
    assert.equal(await member.getByRole('textbox', { name: `Message ${workerTitle}` }).inputValue(),
      `answer.txt:1: ${predictionA} · revision ${a.head}`, label);
    assert.equal(await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, label);
    assert.ok(await check.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${label}: evidence does not widen its panel`);
    assert.match(await check.getByRole('textbox').evaluate((el) => getComputedStyle(el).fontFamily), /Inter/, label);
    assert.match(await check.getByLabel('Source excerpt').evaluate((el) => getComputedStyle(el).fontFamily), /Geist Mono/, label);
    await shot(view, label);
    await view.keyboard.press('Escape');
    await check.waitFor({ state: 'detached' });
    assert.ok(await opener.evaluate((el) => el === document.activeElement), `${label}: Escape returns to checkpoint opener`);
    assert.equal(await crewPanel.isVisible(), true, `${label}: Escape does not close Crew`);
    assert.deepEqual(problems, []);
    console.log(`${label}: revealed Git source and saved test, drafted without sending, Escape returned to opener`);
    await context.close();
  }

  const openerA = await expandReview(row(), a.head);
  const workerComposer = row().getByRole('textbox', { name: `Message ${workerTitle}` });
  const originalDraft = 'An unrelated unsent message.';
  await workerComposer.fill(originalDraft);
  const checkA = await revealCheckpoint(page, openerA, predictionA, a.head, passed, fileAt(a.head));
  const steerRequests = [];
  page.on('request', (request) => {
    if (request.url().endsWith(`/api/crew/${awaiting.threadId}/steer`)) steerRequests.push(request);
  });
  await checkA.getByRole('button', { name: 'Draft a correction' }).press('Enter');
  assert.equal(await workerComposer.inputValue(), `${originalDraft} — answer.txt:1: ${predictionA} · revision ${a.head}`);
  assert.deepEqual(steerRequests, [], 'drafting did not submit to the worker');
  assert.equal((await workerSnapshot()).latestSettledTurn.turnId, a.turnId, 'drafting did not start a turn');
  await page.keyboard.press('Escape');
  await checkA.waitFor({ state: 'detached' });
  assert.ok(await openerA.evaluate((el) => el === document.activeElement));
  await revealCheckpoint(page, openerA, predictionA, a.head, passed, fileAt(a.head));

  for (const [text, decision, status] of [[revision, 'Allow once', 'failed'], [denial, 'Deny', 'denied']]) {
    await request(app, `/api/crew/${awaiting.threadId}/steer`, { text });
    if (status === 'failed') {
      await checkA.waitFor({ state: 'detached' });
      assert.ok(await openerA.evaluate((el) => el === document.activeElement), 'revision invalidation returns focus to the opener');
    }
    await row().getByRole('region', { name: `Test approval for ${workerTitle}` }).getByRole('button', { name: decision }).click();
    const run = await evidence(status);
    if (status === 'failed') {
      assert.equal(run.exitCode, 9);
      assert.equal(run.stdout, 'fixture stdout: answer=43\n');
      const b = (await workerSnapshot()).latestSettledTurn;
      assert.notEqual(b.head, a.head);
      await row().getByText(/^Branch moved /).waitFor();
      assert.ok(await openerA.evaluate((el) => el.getAttribute('aria-expanded') === 'false'));
      await row().getByRole('button', { name: `Review ${b.head.slice(0, 7)}` }).press('Enter');
      await row().getByText(/^Reviewing /).getByLabel(b.head, { exact: true }).waitFor();
      assert.equal(await openerA.count(), 0, 'A’s expanded file and checkpoint do not render on B');
      assert.equal(await workerComposer.inputValue(), originalDraft, 'B restores only the unrelated composer draft');
      await row().getByRole('button', { name: /added, .* removed: answer\.txt/ }).press('Enter');
      const openerB = row().getByRole('button', { name: 'Check this assumption' });
      const checkB = await revealCheckpoint(page, openerB, 'The answer changes again.', b.head, run, fileAt(b.head));
      assert.equal(await checkB.getByText(predictionA, { exact: true }).count(), 0);
      assert.equal(await checkB.getByText(passed.stdout.trim(), { exact: true }).count(), 0);
      await page.keyboard.press('Escape');
      panel = await crew(page, app);
      const afterReload = await expandReview(row(), b.head);
      assert.equal(await checkpoint(page).count(), 0);
      await afterReload.press('Enter');
      assert.equal(await checkpoint(page).getByRole('textbox').inputValue(), '');
      assert.equal(await workerComposer.inputValue(), '');
      await checkpoint(page).getByRole('button', { name: 'Close checkpoint' }).press('Enter');
      assert.ok(await afterReload.evaluate((el) => el === document.activeElement));
      console.log(`assumption revision ${a.head} → ${b.head}: no A checkpoint, prediction, test evidence or draft restored on B`);
      await assertRendered(row(), 'Command failed', run);
      await shot(page, 'worker-verification-04-reloaded-failure');
    } else {
      panel = await crew(page, app);
      assert.equal(run.command, sentinel);
      assert.equal(run.exitCode, undefined);
      await row().getByText('Test command denied', { exact: true }).waitFor();
      await shot(page, 'worker-verification-05-reloaded-denial');
    }
  }

  const phone = await session(browser, { width: 375, height: 812, theme: 'light' });
  const phonePanel = await crew(phone.page, app);
  await phonePanel.getByText('Test command denied', { exact: true }).waitFor();
  assert.equal(await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await shot(phone.page, 'worker-verification-06-phone-light-denied');
  await phone.page.keyboard.press('Escape');

  const waiting = async (except) => until(async () => {
    const current = (await workerSnapshot())?.approval;
    return current && current.requestId !== except ? current : null;
  }, 'worker shell approval');
  await request(app, `/api/crew/${awaiting.threadId}/steer`, { text: denial });
  const prior = await waiting();
  const reason = phone.page.getByRole('button', { name: `${workerTitle} · shell` });
  await reason.press('Enter');
  await phonePanel.locator(`[data-approval-request="${prior.requestId}"]`).getByRole('button', { name: 'Deny' }).focus();
  const interrupt = await request(app, `/api/crew/${awaiting.threadId}/steer`, { text: denial, mode: 'interrupt' });
  assert.equal(interrupt.delivered, 'interrupt');
  const replacement = await waiting(prior.requestId);
  assert.notEqual(replacement.turnId, prior.turnId);
  const late = await rpc(app, 'answer-approval', { sessionId: awaiting.sessionId, requestId: prior.requestId, decision: 'allow' });
  assert.deepEqual(late.result, { accepted: false });
  await phonePanel.locator(`[data-approval-request="${replacement.requestId}"]`).waitFor();
  assert.ok(await phonePanel.evaluate((el) => el.contains(document.activeElement)), 'focus after a superseded decision');
  await phone.page.keyboard.press('Escape');
  await phonePanel.waitFor({ state: 'hidden' });
  assert.ok(await reason.evaluate((el) => el === document.activeElement), 'return to the decision opener');
  assert.deepEqual(phone.problems, []);
  await phone.context.close();
  await row().locator(`[data-approval-request="${replacement.requestId}"]`).getByRole('button', { name: 'Deny' }).click();
  await until(async () => (await workerSnapshot())?.latestSettledTurn?.turnId === replacement.turnId, 'replacement turn settlement');

  const direct = await rpc(app, 'send-message', { sessionId: awaiting.sessionId, content: probe, provider: 'demo', model: 'demo' });
  assert.equal(direct.error, undefined);
  assert.equal(direct.result.mode, 'started');
  const turnId = direct.result.turnId;
  assert.equal(typeof turnId, 'string');
  const events = await until(async () => {
    const snapshot = await request(app, `/api/sessions/${awaiting.sessionId}/events`);
    return snapshot.events.some((event) => event.type === 'turn/end' && event.data.turnId === turnId) ? snapshot.events : null;
  }, 'direct worker turn ending without unrelated approvals');
  const blocked = events.filter((event) => event.type === 'tool/result' && event.data.turnId === turnId);
  assert.deepEqual(blocked.map((event) => [event.data.result.callId, event.data.result.isError]), [
    ['outside-write', true], ['unrelated', true], ['outside-shell', true],
  ]);
  assert.equal(blocked.find((event) => event.data.result.callId === 'unrelated').data.result.approval, 'not-approved');
  assert.equal(existsSync(join(awaiting.worktree, 'ran-sentinel.txt')), false);
  await until(async () => (await workerSnapshot())?.latestSettledTurn?.turnId === turnId, 'direct turn settlement');
  const claim = await request(app, `/api/crew/${awaiting.threadId}/steer`, { text: 'Report without running a command.' });
  assert.equal(claim.delivered, 'turn');
  await until(async () => (await workerSnapshot())?.latestSettledTurn?.turnId === claim.turnId, 'claim-only turn settlement');
  await row().getByText('No test command recorded for this turn.').waitFor();
  assert.equal(await row().getByText('Command exited 0', { exact: true }).count(), 0);

  for (const theme of ['light', 'dark']) for (const width of [375, 760, 1100, 1440]) {
    const label = `focus-${width}-${theme}`;
    const { context, page: view, problems } = await session(browser, { width, height: width <= 760 ? 812 : 900, theme });
    await view.emulateMedia({ reducedMotion: 'reduce' });
    view.setDefaultTimeout(10_000);
    const calls = [];
    view.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      const { method } = JSON.parse(payload);
      if (method === 'answer-approval' || method === 'cancel') calls.push(method);
    }));
    await request(app, `/api/crew/${awaiting.threadId}/steer`, { text: brief });
    const pending = await waiting();
    const crewPanel = await crew(view, app, /^Open board, 1 waiting on you$/);
    const sheet = view.getByRole('dialog', { name: 'Workspace panel' });
    assert.equal(await sheet.isVisible(), width <= 1100, label);
    const allow = crewPanel.locator(`[data-approval-request="${pending.requestId}"]`).getByRole('button', { name: 'Allow once' });
    const otherRequest = row().locator(`[data-approval-request="${pending.requestId}"]`);
    await otherRequest.waitFor();
    const otherControl = row().getByRole('button', { name: 'Review change' });
    await otherControl.focus();
    await allow.and(view.locator(':enabled')).focus();
    assert.ok(await allow.evaluate((el) => el === document.activeElement), `${label}: Allow once focused`);
    await shot(view, `${label}-pending`);
    await view.keyboard.press('Enter');
    await allow.waitFor({ state: 'detached' });
    await crewPanel.getByText('Running tests…', { exact: true }).waitFor();
    assert.ok(await crewPanel.evaluate((el) => el.contains(document.activeElement)), `${label}: focus in Crew`);
    await otherRequest.waitFor({ state: 'detached' });
    assert.ok(await otherControl.evaluate((el) => el === document.activeElement), `${label}: no focus theft`);
    await shot(view, `${label}-answered`);
    await view.keyboard.press('Escape');
    if (width <= 1100) {
      await sheet.waitFor({ state: 'hidden' });
      await view.locator('.extendo-chrome-rail').waitFor({ state: 'hidden' });
      const opener = view.getByRole('button', { name: 'Show workspace panel' });
      assert.ok(await opener.evaluate((el) => el === document.activeElement), `${label}: opener focused`);
    } else {
      assert.ok(await crewPanel.isVisible(), `${label}: docked panel stays open`);
    }
    await shot(view, `${label}-escape`);
    const settled = await until(async () => {
      const turn = (await workerSnapshot())?.latestSettledTurn;
      return turn?.turnId === pending.turnId ? turn : null;
    }, `${label}: worker settlement`);
    assert.equal(settled.verification[0].status, 'passed', label);
    assert.deepEqual(calls, ['answer-approval'], label);
    assert.deepEqual(problems, []);
    console.log(label, pending.turnId, width <= 1100 ? 'returned to opener' : 'docked', calls);
    await context.close();
  }
  assert.equal(readFileSync(join(repo, 'answer.txt'), 'utf8'), '41\n');
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(problems, []);
  console.log('Verified real edit and test, scoped direct input, pass/failure/denial after Crew reload, and untouched project checkout.');
} finally {
  await browser?.close();
  await app?.close();
  if (provider) await new Promise((resolve) => provider.close(resolve));
  rmSync(directory, { recursive: true, force: true });
}
