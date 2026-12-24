import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The PAL for Minecraft palette must cover every Theme token and meet WCAG 2.2 AA contrast.
const qmlDir = new URL('../qml/', import.meta.url);
function walkQml(dirUrl: URL, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkQml(new URL(`${entry.name}/`, dirUrl), rel));
    else if (entry.name.endsWith('.qml')) out.push(rel);
  }
  return out.sort();
}
const files = walkQml(qmlDir);
const source = (name: string) => readFileSync(new URL(name, qmlDir), 'utf8');
const theme = source('Theme.qml');
const paletteBlock = theme.match(/readonly property var defaultPalette:\s*\(\{([\s\S]*?)\}\)/)?.[1] || '';
const defaultPalette: Record<string, string> = Object.fromEntries(
  [...paletteBlock.matchAll(/(\w+)\s*:\s*"(#[0-9a-fA-F]{6,8})"/g)].map(match => [match[1], match[2].toLowerCase()]),
);
const style = vm.createContext({});
vm.runInContext(source('Appearance.js'), style);
const palettes: Record<string, Record<string, string>> = { pal: defaultPalette };
for (const id of Object.keys(style.presets)) for (const accent of Object.keys(style.accents)) {
  for (const saturation of [0, 50, 100]) {
    palettes[id + '/' + accent + '/' + saturation] = style.resolve(defaultPalette,id,accent,saturation);
  }
}
const luminance = (hex: string) => {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
};
const contrast = (palette: Record<string, string>, a: string, b: string) => {
  const [light, dark] = [luminance(palette[a].slice(-6)), luminance(palette[b].slice(-6))].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

// Colours the image editor writes into the user's pixels (annotation ink, the exported mask, the default
// background when flattening, the transparency checkerboard behind an image) are content, not interface.
const contentColours: Record<string, string[]> = { 'ImageWorkbench.qml': ['"#ff3b30"', '"#ffcc00"', '"#34c759"', '"#0a84ff"', '"#ffffff"', '"#000000"', '"#cccccc"'] };
test('interface colours come from Theme tokens, not literals', () => {
  const literals = files.filter(name => name !== 'Theme.qml').flatMap(name => [...source(name).matchAll(/"#[0-9a-fA-F]{3,8}"/g)].filter(match => !contentColours[name]?.includes(match[0])).map(match => `${name}: ${match[0]}`));
  assert.deepEqual(literals, []);
});

test('the default palette covers every Theme color token with valid hex values', () => {
  const tokens = [...theme.matchAll(/property color (\w+): colors\.\w+/g)].map(match => match[1]).sort();
  assert.ok(tokens.length > 30);
  for (const [id, palette] of Object.entries(palettes)) {
    assert.deepEqual(Object.keys(palette).sort(), tokens, id);
    for (const [token, value] of Object.entries(palette)) assert.match(value, /^#(?:[a-f0-9]{6}|[a-f0-9]{8})$/i, `${id}.${token}`);
  }
});

test('no text is set below the 12 px floor of the Theme type scale', () => {
  const small = files.filter(name => name !== 'Theme.qml').flatMap(name => [...source(name).matchAll(/pixelSize\s*:[^;\n}]*/g)]
    .flatMap(match => [...match[0].matchAll(/(?<![\w.])(\d+)(?![\w.])/g)].map(number => Number(number[1])).filter(size => size < 12).map(size => `${name}: ${size} in "${match[0].trim()}"`)));
  assert.deepEqual(small, []);
  const scale = [...theme.matchAll(/property int (caption|secondary|body|section|title|display|wordmark): (?:originalType \? (\d+) : )?(\d+)/g)];
  assert.equal(scale.length, 7);
  for (const [, name, original, standard] of scale) for (const size of [original,standard]) {
    if (size) assert.ok(Number(size) >= 12, `Theme.${name} is ${size} px`);
  }
});

test('control spacing, typography, corners and animation use shared roles', () => {
  const directValue = /\b(?:spacing|padding|radius|duration|font\.pixelSize|(?:left|right|top|bottom)(?:Padding|Margin))\s*:\s*([1-9]\d*(?:\.\d+)?)\s*(?=[;}\n])/g;
  const overrides = files.filter(name => name !== 'Theme.qml').flatMap(name =>
    [...source(name).matchAll(directValue)].map(match => `${name}: ${match[0]}`));
  assert.deepEqual(overrides, []);
});

test('fixed interface dimensions use the shared scale', () => {
  // A one-pixel size is also used as an equal stretch weight by Qt layouts.
  // Match QML declarations so image dimensions in RPC arguments remain content.
  const size = /(?:^|[;{])\s*(?:Layout\.)?(?:width|height|(?:implicit|preferred|minimum|maximum)(?:Width|Height))\s*:\s*(\d+(?:\.\d+)?)\s*(?=[;}\n])/gm;
  const fixed = files.filter(name => name !== 'Theme.qml').flatMap(name =>
    [...source(name).matchAll(size)].filter(match => Number(match[1]) > 1).map(match => `${name}: ${match[0].trim()}`));
  assert.deepEqual(fixed, []);
});

for (const [id, palette] of Object.entries(palettes)) test(`${id} colours meet WCAG 2.2 AA on every surface they sit on (4.5:1 text, 3:1 boundaries)`, () => {
  const light = ['background', 'sidebar', 'surface', 'raised', 'approvalSurface', 'questionSurface', 'warningSurface', 'dangerSurface', 'questionBadge', 'permissionBadge', 'badgeSurface'];
  const dark = ['input', 'selected', 'hoverRow', 'codeSurface', 'disabled'];
  // Composite translucent reading surfaces over pure white, the worst case for light ink.
  const rendered = { ...palette };
  for (const token of ['strip', 'transcript', 'nameplate']) {
    if (palette[token].length === 7) continue;
    const hex = palette[token], alpha = parseInt(hex.slice(1, 3), 16) / 255;
    rendered[token] = '#' + [3, 5, 7].map(offset =>
      Math.round(alpha * parseInt(hex.slice(offset, offset + 2), 16) + (1 - alpha) * 255).toString(16).padStart(2, '0')).join('');
  }
  const check = (inks: string[], surfaces: string[], minimum = 4.5) => {
    for (const ink of inks) for (const surface of surfaces) {
      const ratio = contrast(rendered, ink, surface);
      assert.ok(ratio >= minimum, `${ink} on ${surface}: ${ratio.toFixed(2)}`);
    }
  };
  check(['text', 'muted', 'accentText', 'accent', 'success', 'danger', 'amber', 'warm'], light);
  check(['assistantName', 'playerName'], ['nameplate']);
  check(['userInk', 'userLink', 'userCode'], ['userBubble']);
  check(['replyInk', 'replyLink', 'replyCode'], ['replyBubble']);
  check(['userCode'], ['userSnippet']);
  check(['replyCode'], ['replySnippet']);
  check(['white', 'hint', 'onDark'], [...dark, 'strip', 'transcript']);
  check(['cyan', 'gold', 'positive', 'negative'], ['codeSurface', 'transcript', 'selected', 'strip']);
  check(['onDark', 'hint', 'codeKeyword'], ['codeSurface']);
  check(['white'], ['selection', 'stone', 'stoneHover', 'stonePressed', 'recent']);
  // Original uses light text on its charcoal rows and uses negative as
  // foreground only. Its destructive button hovers on dangerBorder.
  const original = id.startsWith('Original/');
  check(['brightInk'], ['grass', 'grassHover', 'grassPressed', 'danger', original ? 'dangerBorder' : 'negative', 'error']);
  check([original ? 'hint' : 'muted'], ['recent','hoverRow']);
  check([original ? 'edge' : 'accent'], ['selected','recent','hoverRow'],3);
  // Original recessed inputs have a white lower lip and a black upper lip.
  // The outer edges sit against the light panel, the inner lip against the field.
  check(['border', 'borderHover', 'borderStrong', 'primaryBorder', 'dangerBorder', 'warningBorder', 'approvalBorder', 'scrollThumb', 'scrollThumbHover'], original ? light : [...light, 'input'], 3);
  if (original) {
    check(['black'], light, 3);
    check(['white'], ['input', 'selected', 'stone', 'stoneHover'], 3);
  }
  check(['white', 'edge'], dark, 3);
  check(['white'], ['strip', 'transcript'], 3);
});
void join;
