'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { originalAshLaunchAllowed } = require('./original-ash-launch.cjs');
const origin = 'http://127.0.0.1:3048';
test('only the fixed original Ash action from a ready local workspace is accepted', () => {
  const action = `${origin}/desktop/original-ash`;
  assert.equal(originalAshLaunchAllowed(action, `${origin}/daybook`, true), true);
  for (const url of [action+'?url=https://example.com', action+'#extra', action+'/', action.replace('127.0.0.1','localhost'), 'https://chatgpt.com/dots']) {
    assert.equal(originalAshLaunchAllowed(url, `${origin}/daybook`, true), false);
  }
  for (const source of [undefined, 'file:///toolbar.html', 'https://chatgpt.com/dots', `${origin}.evil.test/daybook`]) {
    assert.equal(originalAshLaunchAllowed(action, source, true), false);
  }
  assert.equal(originalAshLaunchAllowed(action, `${origin}/daybook`, false), false);
});
