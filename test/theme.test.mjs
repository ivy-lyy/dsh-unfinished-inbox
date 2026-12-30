// Static checks for the light/dark theme contract in the client bundle.
// Runs without a browser; the host smoke test covers server behaviour.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const marker = '    const CSS_TEXT = `';
const start = source.indexOf(marker);
assert.ok(start >= 0, 'client.js must contain the embedded CSS_TEXT stylesheet');
const cssStart = start + marker.length;
const cssEnd = source.indexOf('`;', cssStart);
assert.ok(cssEnd > cssStart, 'CSS_TEXT must be a closed template literal');
const css = source.slice(cssStart, cssEnd);

// 1. Both themes are present, driven by DSH's own dark attribute.
assert.match(css, /\.ui-page\s*\{[\s\S]*color-scheme:\s*light;/, 'light theme block missing');
assert.match(css, /body\[data-ds-dark-theme\]\s+\.ui-page\s*\{[\s\S]*color-scheme:\s*dark;/, 'dark theme block missing');
assert.match(css, /body\[data-ds-dark-theme\]\s+\.ui-badge\s*\{/, 'sidebar badge must also adapt to dark mode');

// 2. The old cream/orange palette must be gone.
const legacy = ['--ui-terracotta', '--ui-honey', '--ui-teal', '--ui-indigo', '#fbf8f3', '#c9552b', '#d99a3d', '#2f7d6d', '#5566a8', '#dd8a63', '#b6481f'];
for (const token of legacy) {
  assert.equal(source.includes(token), false, `legacy warm palette token is still present: ${token}`);
}

// 3. Every referenced --ui-* token resolves. Tone-scoped locals are allowed.
const defined = new Set([...css.matchAll(/(--ui-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
const referenced = new Set([...css.matchAll(/var\((--ui-[a-z0-9-]+)(?=[,)])/g)].map((m) => m[1]));
const localToneVars = new Set(['--ui-ink', '--ui-soft', '--ui-line', '--ui-dotc']);
const missing = [...referenced].filter((name) => !defined.has(name) && !localToneVars.has(name));
assert.deepEqual(missing, [], `CSS references undefined custom properties: ${missing.join(', ')}`);
assert.equal(/--ui-font\s*:\s*var\(--ui-font\)/.test(css), false, '--ui-font must not reference itself');

// 4. Priority is the only coral signal; type chips use the cool tone set.
assert.match(css, /\.ui-kind--priority\s*\{[\s\S]*background:\s*var\(--ui-priority-bg\);[\s\S]*color:\s*var\(--ui-priority-ink\);/, 'priority chip must be the filled coral accent');
assert.match(css, /\.ui-row\[data-priority="high"\]::before\s*\{[\s\S]*width:\s*4px;[\s\S]*background:\s*var\(--ui-coral\);/, 'high-priority rows must carry the coral bar');
assert.match(css, /\.ui-row\[data-priority="high"\]\s*\{[\s\S]*background:\s*var\(--ui-high-bg\);/, 'high-priority rows must carry the tinted surface');
for (const tone of ['blue', 'green', 'action', 'slate', 'neutral']) {
  assert.ok(css.includes(`.ui-tone-${tone}`), `tone class ui-tone-${tone} missing`);
}
for (const oldTone of ['terracotta', 'honey', 'teal', 'indigo']) {
  assert.equal(source.includes(`ui-tone-${oldTone}`), false, `old tone reference remains: ui-tone-${oldTone}`);
}

// 5. The chosen palettes are present (light A / dark C anchors).
for (const anchor of ['#e9f3ff', '#e9f5f4', '#145d5c', '#cf4138', '#0c141d', '#0f1822', '#2bb5a4', '#ff766a']) {
  assert.ok(css.includes(anchor), `chosen palette anchor missing: ${anchor}`);
}

// 6. Basic stylesheet sanity: balanced braces and no stray backtick.
const openBraces = (css.match(/\{/g) || []).length;
const closeBraces = (css.match(/\}/g) || []).length;
assert.equal(openBraces, closeBraces, 'CSS braces must be balanced');
assert.equal(css.includes('`'), false, 'embedded CSS must not contain a backtick');
assert.equal(/\.ui-groups\s*\{[^}]*repeat\(2/.test(css), false, 'By-conversation groups must stay single-column so a short group cannot leave a large grid gap');

console.log(`theme test passed (${defined.size} tokens, ${openBraces} rule blocks)`);
