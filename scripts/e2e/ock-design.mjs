import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startServer } from '../../apps/server/dist/index.js';
import { launch, outDir, root } from './app.mjs';

function measure({ palette, focus }) {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  function paint(...layers) {
    ctx.clearRect(0, 0, 1, 1);
    for (const color of layers) {
      if (!CSS.supports('color', color)) throw new Error(`Invalid color: ${color}`);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
    }
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (a !== 255) throw new Error(`Missing opaque backdrop: ${layers}`);
    const linear = [r, g, b].map((c) => c / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.05 + 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  }
  const failures = [];
  const worst = {};
  function check(name, fg, layers, floor, where) {
    const bg = paint(...layers);
    const ink = paint(...layers, fg);
    const ratio = Math.max(bg / ink, ink / bg);
    if (!worst[name] || worst[name].ratio > ratio) worst[name] = { ratio, where };
    if (ratio < floor) failures.push(`${name} on ${where}: ${ratio.toFixed(3)} < ${floor}`);
  }
  const probe = document.createElement('div');
  document.body.append(probe);
  function token(name) {
    if (!getComputedStyle(probe).getPropertyValue(`--${name}`)) throw new Error(`Missing --${name}`);
    probe.style.backgroundColor = `var(--${name})`;
    return getComputedStyle(probe).backgroundColor;
  }
  if (palette) {
    const text = ['text', 'muted-1', 'muted-2', 'accent', 'warning-text', 'success-text', 'destructive-text'];
    const marks = ['ring', 'control-border', 'warning', 'success', 'destructive', 'icon-muted'];
    for (const stack of [
      [], ['surface-1'], ['surface-2'], ['surface-3'], ['surface-4'], ['surface-raised'],
      ['sidebar'], ['sidebar', 'state-hover'], ['sidebar', 'surface-selected'], ['sidebar', 'inset'],
      ['inset'], ['inset', 'state-hover'], ['inset', 'accent-soft'], ['destructive-soft'], ['accent-soft'],
    ]) {
      const layers = ['canvas', ...stack].map(token);
      for (const name of text) check(name, token(name), layers, 4.5, stack.join('/') || 'canvas');
      for (const name of marks) check(name, token(name), layers, 3, stack.join('/') || 'canvas');
    }
    for (const name of ['accent-fill', 'accent-fill-hover']) check('accent-ink', token('accent-ink'), [token(name)], 4.5, name);
    for (const name of ['paper', 'surface-1', 'surface-2']) check('muted-3', token('muted-3'), [token(name)], 3, name);
    const borders = ['border-1', 'border-2', 'border-3'].map((name) => paint(token(name)));
    if (new Set(borders).size !== 3) failures.push('The three border tiers collapsed');
  }
  const ring = token('ring');
  const fill = token('accent-fill');
  probe.remove();
  function background(node) {
    const layers = [];
    for (let current = node; current; current = current.parentElement) {
      layers.unshift(getComputedStyle(current).backgroundColor);
    }
    return layers;
  }
  if (focus) {
    let node = document.activeElement;
    while (node && getComputedStyle(node).outlineStyle === 'none') node = node.parentElement;
    if (!node || !document.activeElement.matches(':focus-visible')) failures.push('Missing keyboard focus');
    else {
      const style = getComputedStyle(node);
      if (style.outlineColor !== ring || !parseFloat(style.outlineOffset)) failures.push('Missing offset sodium ring');
      check('focus', style.outlineColor, background(parseFloat(style.outlineOffset) < 0 ? node : node.parentElement), 3, node.className);
    }
  }
  const surface = document.querySelector('dialog[open]') ?? document.querySelector('[aria-modal="true"]') ?? document.body;
  if (innerWidth <= 480 && surface.matches('[aria-modal="true"]') && surface.getBoundingClientRect().width !== innerWidth) {
    failures.push(`Narrow sheet: ${surface.className}`);
  }
  const touch = matchMedia('(pointer: coarse)').matches;
  for (const el of surface.querySelectorAll('*')) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || !el.checkVisibility({ visibilityProperty: true })) continue;
    const style = getComputedStyle(el);
    const name = el.getAttribute('class') || el.tagName;
    if (el.matches('button, summary, [role="option"]')) {
      if (touch && (rect.height < 44 || rect.width < 44)) failures.push(`${name}: ${rect.width}×${rect.height}`);
      if (style.backgroundColor === fill && !el.matches('.extendo-chrome-new')) failures.push(`Extra sodium fill: ${name}`);
      if (!el.matches(':disabled, [aria-disabled="true"]') && style.borderLeftStyle === 'solid'
        && style.borderLeftColor !== 'rgba(0, 0, 0, 0)') {
        check('boundary', style.borderLeftColor, background(el.parentElement), 3, name);
        check('inner edge', style.borderLeftColor, background(el), 3, name);
      }
    }
    if (el.matches('svg.lucide')) check('icon', style.color, background(el), 3, name);
    if (el.matches('input:placeholder-shown, textarea:placeholder-shown') && el.placeholder) {
      check('placeholder', getComputedStyle(el, '::placeholder').color, background(el), 4.5, name);
    }
    if ([...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim())) {
      check('copy', style.color, background(el), 4.5, name);
    }
    if (el.matches('main, [role="tabpanel"], [role="dialog"], dialog, .extendo-chrome-header-inner, [data-worker-verification]')
      && el.scrollWidth > el.clientWidth + 1) failures.push(`Overflow: ${name}`);
  }
  if (document.documentElement.scrollWidth > innerWidth) failures.push('Viewport overflow');
  return { failures, worst };
}

export async function audit(page, name, { palette = false, focus = false } = {}) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.allSettled(document.getAnimations().filter((a) => a.effect.getTiming().iterations === 1).map((a) => a.finished));
  });
  const { failures, worst } = await page.evaluate(measure, { palette, focus });
  await page.screenshot({ path: join(outDir, `${name}.png`) });
  if (palette) console.table(worst);
  assert.deepEqual(failures, [], name);
  console.log(`✓ ${name}: ${worst.copy.ratio.toFixed(2)} text / ${worst.icon.ratio.toFixed(2)} icon`);
}

async function walk(browser, theme, width) {
  const home = mkdtempSync(join(tmpdir(), 'ock-design-'));
  const repo = join(home, 'text-kit');
  const path = 'src/format/long-directory-name/nested/truncate.ts';
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@extendo.local');
  git('config', 'user.name', 'Extendo Test');
  writeFileSync(join(repo, path), 'export const example = "brief";\n');
  git('add', path);
  git('commit', '-qm', 'Start a text kit');
  writeFileSync(join(repo, path), `export const example = "${'a very long line '.repeat(40)}";\n`);
  const server = await startServer({ dataDir: join(home, 'app'), seed: false, env: {}, port: 0, webRoot: join(root, 'apps/web/dist') });
  const phone = width <= 760;
  const page = await browser.newPage({
    baseURL: server.url,
    viewport: { width, height: phone ? 812 : 960 }, hasTouch: phone,
    reducedMotion: phone ? 'reduce' : 'no-preference',
  });
  const frame = (label, opts) => audit(page, `${theme}-${width}-${label}`, opts);
  const button = (name) => page.getByRole('button', { name, exact: true });
  page.setDefaultTimeout(5000);
  try {
    await page.addInitScript((value) => localStorage.setItem('extendo-theme', value), theme);
    await page.goto(server.url);
    await page.locator(`html[data-theme="${theme}"] .extendo-home button`).first().waitFor();
    await frame('home', { palette: width === 1440 });
    await page.getByRole('main').getByRole('button', { name: 'Open folder' }).click();
    const input = page.getByLabel('Local directory');
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    await input.fill(join(repo, 'missing'));
    await input.press('Enter');
    await page.getByRole('dialog').getByRole('alert').waitFor();
    assert.equal(await input.inputValue(), join(repo, 'missing'));
    await frame('invalid-path');
    await input.fill(repo);
    await input.press('Enter');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    const projects = await (await page.request.get('/api/projects')).json();
    assert.deepEqual(projects.map((p) => p.path), [repo]);
    await frame('project');
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox').waitFor();
    await frame('palette', { focus: true });
    await page.keyboard.press('Escape');
    if (phone) await button('Open navigation').click();
    await page.locator('.extendo-chrome-settings').click();
    await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: /OpenAI/ }).first().waitFor();
    await frame('providers');
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    if (phone && !await page.locator('.extendo-chrome-sidebar').isVisible()) await button('Open navigation').click();
    await page.locator('.extendo-chrome-new').click();
    await page.locator('.extendo-chrome-runstate').waitFor();
    const title = `مراجعة النصوص ${'and a very long title '.repeat(6)}— ملف`;
    const response = await page.request.post('/api/threads', { data: { projectId: projects[0].id, title } });
    assert.equal(response.status(), 201);
    console.log(theme, width, git('rev-parse', 'HEAD'), (await response.json()).id);
    await page.reload();
    if (phone) await button('Open navigation').click();
    const row = page.locator('[data-thread-row]').filter({ hasText: title });
    await row.waitFor();
    assert.equal(await row.locator('.extendo-chrome-thread-title').evaluate((el) => getComputedStyle(el).lineHeight), phone ? '22px' : '18px');
    await row.focus();
    await row.press('Enter');
    await page.locator('.extendo-chrome-context h1').filter({ hasText: title }).waitFor();
    assert.ok(await page.locator('.extendo-chrome-runstate').isVisible());
    assert.ok(await page.locator('.extendo-chrome-context h1').evaluate((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth));
    await frame('thread');
    if (phone) {
      await button('Open navigation').press('Enter');
      assert.equal(await page.locator('.extendo-chrome-sidebar').evaluate((el) => getComputedStyle(el).transform), 'none');
      await frame('navigation');
      await page.keyboard.press('Escape');
      assert.ok(await button('Open navigation').evaluate((el) => el === document.activeElement));
    } else {
      await page.locator('[data-thread-row]:not([aria-current])').first().hover();
      await frame('hover');
    }
    if (width <= 1100) await button('Show workspace panel').press('Enter');
    await page.getByRole('tab', { name: 'Changes' }).click();
    assert.equal(await page.getByTestId('checkout-path').getAttribute('title'), repo);
    const file = page.getByRole('button', { name: new RegExp(`^${path},`) });
    await file.press('Enter');
    const scroller = page.locator('.cm-scroller').first();
    await scroller.waitFor();
    await frame('changes', { focus: true });
    assert.ok(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === 'auto'));
    assert.equal(await scroller.evaluate((el) => getComputedStyle(el).fontSize), phone ? '14px' : '12px');
    assert.match(await scroller.evaluate((el) => getComputedStyle(el).fontFamily), /^"Geist Mono/);
    assert.equal(await page.locator('body').evaluate((el) => getComputedStyle(el).fontSize), phone ? '15px' : '13px');
    assert.match(await page.locator('body').evaluate((el) => getComputedStyle(el).fontFamily), /^"Inter Variable"/);
    if (width <= 1100) {
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      assert.ok(await button('Show workspace panel').evaluate((el) => el === document.activeElement));
    }
  } finally {
    await page.close();
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const browser = await launch();
  try {
    for (const theme of ['light', 'dark']) {
      for (const width of [1440, 1100, 760, 390, 375]) await walk(browser, theme, width);
    }
  } finally {
    await browser.close();
  }
}
