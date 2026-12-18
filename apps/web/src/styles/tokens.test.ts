import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, 'tokens.css'), 'utf8');

type RGB = number[];

function srgb(lightness: number, chroma: number, hue: number): RGB {
  const a = chroma * Math.cos(hue * Math.PI / 180);
  const b = chroma * Math.sin(hue * Math.PI / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
}

function token(name: string): { light: RGB; dark: RGB } {
  function resolve(key: string, theme: 'light' | 'dark'): RGB {
    const value = css.match(new RegExp(`--${key}:\\s*([^;]+);`))?.[1];
    if (!value) throw new Error(`Missing --${key}`);
    const pair = value.match(/^light-dark\(([^,]+),\s*([^,]+)\)$/);
    const color = pair ? pair[theme === 'light' ? 1 : 2]! : value;
    if (/^#[\da-f]{6}$/i.test(color)) return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
    const anchor = color.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/);
    if (anchor) return srgb(Number(anchor[1]), Number(anchor[2]), Number(anchor[3]));
    const alias = color.match(/^var\(--([\w-]+)\)$/);
    if (alias) return resolve(alias[1]!, theme);
    const mix = color.match(/^color-mix\(in srgb, var\(--([\w-]+)\) ([\d.]+)%, var\(--([\w-]+)\)\)$/);
    if (!mix) throw new Error(`Unsupported opaque token --${key}: ${color}`);
    const first = resolve(mix[1]!, theme);
    const weight = Number(mix[2]) / 100;
    const second = resolve(mix[3]!, theme);
    return first.map((v, i) => v * weight + second[i]! * (1 - weight));
  }
  return { light: resolve(name, 'light'), dark: resolve(name, 'dark') };
}

function luminance(channels: RGB): number {
  const linear = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: RGB, b: RGB): number {
  const [high, low] = [luminance(a), luminance(b)].sort((left, right) => right - left);
  return (high! + 0.05) / (low! + 0.05);
}

const themes = ['light', 'dark'] as const;
const reading = ['paper', 'surface-1', 'surface-2'] as const;
const controls = ['paper', 'surface-1', 'surface-2', 'surface-3'] as const;

describe('the palette', () => {
  it.each(themes)('keeps body and secondary text readable on every surface in %s', (theme) => {
    for (const name of ['text', 'muted-1'] as const) {
      for (const surface of controls) {
        const ratio = contrast(token(name)[theme], token(surface)[theme]);
        expect(ratio, `--${name} on --${surface} in ${theme}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const surface of reading) {
      const ratio = contrast(token('muted-2')[theme], token(surface)[theme]);
      expect(ratio, `--muted-2 on --${surface} in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(themes)('keeps the quietest step above 3:1 in %s', (theme) => {
    for (const surface of reading) {
      const ratio = contrast(token('muted-3')[theme], token(surface)[theme]);
      expect(ratio, `--muted-3 on --${surface} in ${theme}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(themes)('keeps the accent readable as text in %s', (theme) => {
    for (const surface of reading) {
      const ratio = contrast(token('accent')[theme], token(surface)[theme]);
      expect(ratio, `--accent on --${surface} in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(themes)('keeps ink on the solid accent control readable in %s', (theme) => {
    expect(contrast(token('accent-ink')[theme], token('accent-fill')[theme])).toBeGreaterThanOrEqual(4.5);
  });

  it('reserves exactly one accent hue for both themes', () => {
    expect(token('accent')).toEqual(token('accent-fill'));
    expect(token('ring')).toEqual(token('accent'));
  });

  it.each(themes)('keeps status text and required marks distinct on selected rows in %s', (theme) => {
    const selected = token('surface-4')[theme];
    for (const name of ['destructive', 'success', 'warning']) {
      expect(contrast(token(`${name}-text`)[theme], selected)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(name)[theme], selected)).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(token('control-border')[theme], selected)).toBeGreaterThanOrEqual(3);
    expect(contrast(token('ring')[theme], selected)).toBeGreaterThanOrEqual(3);
    expect(contrast(token('accent-ink')[theme], token('accent-fill-hover')[theme])).toBeGreaterThanOrEqual(4.5);
  });
});
