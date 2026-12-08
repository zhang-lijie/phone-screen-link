import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g').exec(css);
  assert.ok(match, `expected CSS rule for ${selector}`);
  return match[1];
}

test('tool rail icons share one palette: pure white idle and green selected', () => {
  assert.match(css, /--nav-icon-idle:\s*#fff\b/);
  assert.match(css, /--nav-icon-selected:\s*#10b981\b/);
  for (const selector of [
    '#stream .control-button > svg',
    '#stream .control-wrapper > label.control-button > svg',
    '#stream .control-button.settings-button > svg',
    '#stream .control-button.wireless-button > svg',
  ]) {
    assert.match(rule(selector), /fill:\s*var\(--nav-icon-idle\)/, `${selector} uses the idle colour`);
  }
  assert.match(rule('#stream .control-wrapper > input[type="checkbox"]:checked + label > svg'), /fill:\s*var\(--nav-icon-selected\)/);
});

test('open panels mark their tool icon as selected', () => {
  assert.match(rule('body.settings-open #stream .control-button.settings-button > svg'), /fill:\s*var\(--nav-icon-selected\)/);
  assert.match(rule('body.wireless-open #stream .control-button.wireless-button > svg'), /fill:\s*var\(--nav-icon-selected\)/);
});

test('engine SVGs with a baked fill variable follow the same palette', () => {
  // Engine icons put fill="var(--svg-button-fill)" on <path>, so recolouring
  // only <svg> cannot reach them; the variable must be overridden per state.
  assert.match(rule('#stream .control-button'), /--svg-button-fill:\s*var\(--nav-icon-idle\)/);
  assert.match(
    rule('#stream .control-wrapper > input[type="checkbox"]:checked + label.control-button'),
    /--svg-button-fill:\s*var\(--nav-icon-selected\)/,
  );
  assert.match(rule('body.settings-open #stream .control-button.settings-button'), /--svg-button-fill:\s*var\(--nav-icon-selected\)/);
  assert.match(rule('body.wireless-open #stream .control-button.wireless-button'), /--svg-button-fill:\s*var\(--nav-icon-selected\)/);
});

test('tool rail hover adds a soft glow without changing icon size', () => {
  assert.match(rule('#stream .control-button:hover'), /box-shadow:/);
  assert.match(rule('#stream .control-button:hover > svg'), /drop-shadow\(/);
  assert.match(rule('#stream .control-wrapper > label.control-button:hover > svg'), /drop-shadow\(/);
  assert.doesNotMatch(css, /#stream \.control-button:hover > svg\s*\{[^}]*transform:/);
});

test('selected icons keep green while hovered', () => {
  assert.match(rule('body.settings-open #stream .control-button.settings-button:hover > svg'), /fill:\s*var\(--nav-icon-selected\)/);
  assert.match(rule('body.wireless-open #stream .control-button.wireless-button:hover > svg'), /fill:\s*var\(--nav-icon-selected\)/);
});
