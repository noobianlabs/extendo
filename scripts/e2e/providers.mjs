/**
 * Bring your own key, from inside the app, driven in a real browser against the real server and a
 * local stand-in for a provider.
 *
 * Nothing here talks to a real provider and no real key is used. The stub answers exactly one chat
 * request, records the key it received, and can be told to refuse — which is how the failure state is
 * produced without inventing one. The run asserts the key the person typed never reaches the DOM after
 * it is saved, that the panel reports the state the server is really in, and that the demo still works
 * while another provider is configured.
 */
import { createServer } from 'node:http';
import { mkdirSync, rmSync } from 'node:fs';
import { boot, launch, outDir, session, settle, shot } from './app.mjs';

const KEY = 'sk-stub-7c41e2b9d8a6f03d';
const STUB_MODEL = 'stub-model';

function check(condition, message) {
  if (!condition) throw new Error('Assertion failed: ' + message);
  console.log('  ✓ ' + message);
}

/** A local OpenAI-compatible endpoint: one model, one route, and a key it can be told to refuse. */
async function providerStub() {
  const state = { accept: undefined, calls: [] };
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const key = String(request.headers.authorization ?? '').replace(/^Bearer /, '');
    state.calls.push({ key, url: request.url, body: raw ? JSON.parse(raw) : undefined });
    if (String(request.url) !== '/v1/chat/completions') {
      response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'no such route' } }));
      return;
    }
    if (state.accept && key !== state.accept) {
      response.writeHead(401, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ model: 'stub-model-1', choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function openSettings(page) {
  await page.getByRole('button', { name: /^Provider settings/ }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  return dialog;
}

async function revealOpenAI(dialog) {
  const toggle = dialog.getByRole('button', { name: /OpenAI compatible/ });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await dialog.getByLabel(/^(API key|Replace key)$/).first().waitFor();
  return toggle;
}

async function configure(dialog, baseUrl) {
  await dialog.getByLabel('API key', { exact: true }).fill(KEY);
  await dialog.getByLabel('Base URL').fill(baseUrl);
  await dialog.getByLabel('Model', { exact: true }).fill(STUB_MODEL);
  await dialog.getByRole('button', { name: 'Add key' }).click();
  await dialog.getByText(`Ending ••••${KEY.slice(-4)}`).waitFor();
}

async function testConnection(dialog, expected) {
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await dialog.getByText(expected).waitFor({ timeout: 20_000 });
}

/** The answer to the button the person just pressed has to be on screen, not below the fold. */
async function resultInView(page, label) {
  const facts = await page.evaluate(() => {
    const result = document.querySelector('dialog[open] [role="status"], dialog[open] [role="alert"]');
    if (!result) return { found: false };
    let scroller = result.parentElement;
    while (scroller && scroller !== document.body
      && !(scroller.scrollHeight > scroller.clientHeight + 1 && getComputedStyle(scroller).overflowY !== 'visible')) {
      scroller = scroller.parentElement;
    }
    const box = result.getBoundingClientRect();
    const view = (scroller && scroller !== document.body ? scroller : document.documentElement).getBoundingClientRect();
    return {
      found: true,
      inside: box.top >= view.top + 7 && box.bottom <= view.bottom - 7,
      gap: Math.round(view.bottom - box.bottom),
      top: Math.round(box.top), bottom: Math.round(box.bottom),
      viewTop: Math.round(view.top), viewBottom: Math.round(view.bottom),
    };
  });
  check(facts.found && facts.inside,
    `${label}: the result line is fully visible with room to spare (${facts.top}–${facts.bottom} inside ${facts.viewTop}–${facts.viewBottom}, ${facts.gap}px above the footer)`);
}

/** Waits until the local endpoint has seen another request, so Enter is proven by the wire. */
async function untilCalls(stub, count) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (stub.state.calls.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The endpoint saw ${stub.state.calls.length} requests, expected ${count}`);
}

/** The key must not be in the markup, in any input's value, or in anything the page kept. */
async function keyIsAbsent(page, key, label) {
  const seen = await page.evaluate((secret) => {
    const html = document.documentElement.outerHTML;
    const values = Array.from(document.querySelectorAll('input, textarea')).map((field) => field.value);
    let storage = '';
    try { storage = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }); } catch {}
    return { html, values, storage, hit: html.includes(secret) || values.some((value) => value.includes(secret)) || storage.includes(secret) };
  }, key);
  check(!seen.hit, `${label}: the raw key is nowhere in the DOM, an input value, or web storage`);
}

async function layout(page, label) {
  const facts = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[open]');
    const box = dialog?.getBoundingClientRect();
    const clipped = Array.from(dialog?.querySelectorAll('*') ?? [])
      .filter((node) => {
        const style = getComputedStyle(node);
        return node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 2 && style.overflowX === 'visible';
      })
      .map((node) => (node.className || node.tagName).toString().slice(0, 60));
    return {
      viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      dialog: box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom } : null,
      clipped,
    };
  });
  check(facts.scrollWidth <= facts.viewport + 1, `${label}: nothing overflows the viewport horizontally`);
  check(Boolean(facts.dialog) && facts.dialog.left >= -0.5 && facts.dialog.right <= facts.viewport + 0.5,
    `${label}: the settings dialog sits inside the viewport`);
  check(facts.clipped.length === 0, `${label}: no clipped text inside the dialog` + (facts.clipped.length ? ': ' + facts.clipped.join(', ') : ''));
}

async function main() {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const stub = await providerStub();
  const app = await boot({ env: {} });
  const browser = await launch();
  try {
    const dark = await session(browser, { theme: 'dark' });
    const { page, problems } = dark;
    page.setDefaultTimeout(20_000);
    console.log('Providers in Settings at 1440×900, dark');

    await page.goto(app.url, { waitUntil: 'load' });
    await page.getByRole('button', { name: /^Provider settings/ }).first().waitFor();
    check(await page.getByRole('button', { name: /^Provider settings: Demo/ }).first().count() === 1,
      'with no key anywhere, the thread runs on the demo provider');

    await page.getByRole('textbox', { name: 'Message' }).fill('Say hello');
    await page.getByRole('button', { name: 'Send message' }).click();
    await page.getByText(/The empty state is the only place that drops the query/).first().waitFor({ timeout: 25_000 });
    check(true, 'the demo provider still answers a turn while nothing is configured');

    let dialog = await openSettings(page);
    check(await dialog.getByRole('heading', { name: 'API keys' }).count() === 1, 'the panel is the API keys section of Settings');
    const rows = await dialog.getByRole('listitem').allInnerTexts();
    check(rows.length === 4 && /Demo/.test(rows[0]) && /DeepSeek/.test(rows[1]) && /OpenAI compatible/.test(rows[2])
      && /Anthropic/.test(rows[3]),
    'the panel lists every provider: ' + rows.map((row) => row.replace(/\s+/g, ' ')).join(' | '));
    check(/Local, no key/.test(rows[0]) && rows.slice(1).every((row) => /Not configured/.test(row)),
      'with only the demo available, every keyed provider reports “Not configured”');

    await revealOpenAI(dialog);
    await configure(dialog, `${stub.url}/v1`);
    check(true, `the panel reports “Ending ••••${KEY.slice(-4)}” after the key is saved`);
    await keyIsAbsent(page, KEY, 'after saving');
    check(await dialog.getByLabel('Replace key').inputValue() === '', 'the key field is empty again after saving, not filled with the stored key');
    check(await dialog.getByText('Saved on this machine. Extendo never reads the key back to you.').count() === 1,
      'the panel says where the key went without repeating it');

    await testConnection(dialog, /^Answered by stub-model-1 · \d+ ms$/);
    await resultInView(page, '1440 dark');
    const answered = stub.state.calls.at(-1);
    check(answered?.key === KEY, 'the test request reached the endpoint with the stored key');
    check(JSON.stringify(answered?.body) === JSON.stringify({ model: STUB_MODEL, messages: [{ role: 'user', content: 'ping' }], stream: false }),
      'the test is one minimal request: ' + JSON.stringify(answered?.body));
    const calls = stub.state.calls.length;
    await dialog.getByRole('button', { name: 'Test connection' }).focus();
    await page.keyboard.press('Enter');
    await untilCalls(stub, calls + 1);
    check(true, 'Enter on the focused Test connection button runs the test');

    await settle(page, 300);
    await shot(page, '01-1440-dark-configured');
    await layout(page, '1440 dark');

    stub.state.accept = 'a-key-the-endpoint-does-not-accept';
    await testConnection(dialog, /^HTTP 401 · Incorrect API key provided: \[redacted\]$/);
    await resultInView(page, '1440 dark, refusal');
    check(true, 'a refused key shows the provider’s status and its own words, with the key redacted out');
    await keyIsAbsent(page, KEY, 'after a failed test');
    await settle(page, 300);
    await shot(page, '02-1440-dark-refused');

    await dialog.getByRole('button', { name: 'Remove key' }).click();
    await dialog.getByText('Remove the saved key and endpoint?').waitFor();
    await dialog.getByRole('button', { name: 'Keep' }).click();
    check(await dialog.getByText(`Ending ••••${KEY.slice(-4)}`).count() === 1, 'removing a key asks first, and keeping it leaves the key configured');
    check(await (await fetch(app.url + '/api/providers')).json()
      .then((list) => list.find((provider) => provider.id === 'openai').configured), 'the kept key is still on the server');

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.reload({ waitUntil: 'load' });
    dialog = await openSettings(page);
    await revealOpenAI(dialog);
    check(await dialog.getByText(`Ending ••••${KEY.slice(-4)}`).count() === 1, 'the stored key survives a reload');
    check(await dialog.getByLabel('Replace key').inputValue() === '', 'the reloaded panel still does not read the key back');
    await keyIsAbsent(page, KEY, 'after a reload');
    check(problems.length === 0, 'no console errors: ' + (problems.join(' | ') || 'none'));
    await dark.context.close();

    stub.state.accept = KEY;
    console.log('light theme, 1440×900');
    const light = await session(browser, { theme: 'light' });
    light.page.setDefaultTimeout(20_000);
    await light.page.goto(app.url, { waitUntil: 'load' });
    await light.page.getByRole('button', { name: /^Provider settings/ }).first().waitFor();
    const lightDialog = await openSettings(light.page);
    await revealOpenAI(lightDialog);
    await testConnection(lightDialog, /^Answered by stub-model-1 · \d+ ms$/);
    await resultInView(light.page, '1440 light');
    await settle(light.page, 300);
    await shot(light.page, '03-1440-light-configured');
    await layout(light.page, '1440 light');
    check(light.problems.length === 0, 'no console errors in the light theme: ' + (light.problems.join(' | ') || 'none'));
    await light.context.close();

    console.log('390×844');
    const phone = await session(browser, { width: 390, height: 844 });
    phone.page.setDefaultTimeout(20_000);
    await phone.page.goto(app.url, { waitUntil: 'load' });
    await phone.page.getByRole('button', { name: /^Provider settings/ }).first().waitFor();
    const phoneDialog = await openSettings(phone.page);
    await revealOpenAI(phoneDialog);
    await testConnection(phoneDialog, /^Answered by stub-model-1 · \d+ ms$/);
    await resultInView(phone.page, '390 dark');
    await keyIsAbsent(phone.page, KEY, '390 dark');
    await settle(phone.page, 300);
    await shot(phone.page, '04-390-dark-configured');
    await layout(phone.page, '390 dark');
    await phone.context.close();

    const lightPhone = await session(browser, { width: 390, height: 844, theme: 'light' });
    lightPhone.page.setDefaultTimeout(20_000);
    await lightPhone.page.goto(app.url, { waitUntil: 'load' });
    await lightPhone.page.getByRole('button', { name: /^Provider settings/ }).first().waitFor();
    const lightPhoneDialog = await openSettings(lightPhone.page);
    await revealOpenAI(lightPhoneDialog);
    stub.state.accept = 'refused-again';
    await testConnection(lightPhoneDialog, /^HTTP 401 · Incorrect API key provided: \[redacted\]$/);
    await resultInView(lightPhone.page, '390 light, refusal');
    await settle(lightPhone.page, 300);
    await shot(lightPhone.page, '05-390-light-refused');
    await layout(lightPhone.page, '390 light');
    await lightPhoneDialog.getByRole('button', { name: 'Remove key' }).click();
    await lightPhoneDialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await lightPhoneDialog.getByLabel('API key', { exact: true }).waitFor();
    check(/Not configured/.test(await lightPhoneDialog.getByRole('button', { name: /OpenAI compatible/ }).innerText()),
      'confirming the removal drops the provider back to “Not configured” and offers the key field again');
    check(await (await fetch(app.url + '/api/providers')).json()
      .then((list) => list.find((provider) => provider.id === 'openai').configured) === false, 'the removed key is gone from the server');
    check(lightPhone.problems.length === 0, 'no console errors on the phone in light: ' + (lightPhone.problems.join(' | ') || 'none'));
    await lightPhone.context.close();

    console.log('a key that came from the environment');
    const fromEnv = await boot({ env: { OPENAI_API_KEY: 'sk-environment-1a2b3c4d5e6f', OPENAI_BASE_URL: `${stub.url}/v1`, OPENAI_MODEL: STUB_MODEL } });
    try {
      const env = await session(browser, { theme: 'dark' });
      env.page.setDefaultTimeout(20_000);
      await env.page.goto(fromEnv.url, { waitUntil: 'load' });
      await env.page.getByRole('button', { name: /^Provider settings/ }).first().waitFor();
      const envDialog = await openSettings(env.page);
      const toggle = envDialog.getByRole('button', { name: /OpenAI compatible/ });
      await toggle.click();
      await envDialog.getByText('Set by').waitFor();
      check(await envDialog.getByLabel('API key', { exact: true }).count() === 0,
        'a provider configured by the environment offers no key field, so nothing stored can silently lose to it');
      check(/OPENAI_API_KEY/.test(await envDialog.getByText('Set by').innerText()), 'the panel names the variable that wins');
      check(/Environment/.test(await toggle.innerText()), 'the provider configured by the environment says so on its row');
      check(/ending ••••5e6f/.test(await envDialog.innerText()), 'and the note reveals only the tail of the environment key');
      await keyIsAbsent(env.page, 'sk-environment-1a2b3c4d5e6f', 'environment key');
      await settle(env.page, 300);
      await shot(env.page, '06-1440-dark-environment');
      await layout(env.page, '1440 dark environment');
      check(env.problems.length === 0, 'no console errors for the environment key: ' + (env.problems.join(' | ') || 'none'));
      await env.context.close();
    } finally {
      await fromEnv.close();
    }
    console.log('\nAll provider checks passed.');
  } finally {
    await browser.close();
    await app.close();
    await stub.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
