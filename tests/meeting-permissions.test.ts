import assert from 'node:assert/strict';
import test from 'node:test';
import config from '../next.config';

test('meeting capture headers permit only self in the desktop build and stay disabled on the hosted site', async () => {
  const previous = process.env.ASH_BUILD_DESKTOP;
  try {
    process.env.ASH_BUILD_DESKTOP = '1';
    const desktop = await config.headers!();
    const desktopPolicy = desktop[0].headers.find(header => header.key === 'Permissions-Policy')!.value;
    assert.match(desktopPolicy, /microphone=\(self\)/);
    assert.match(desktopPolicy, /display-capture=\(self\)/);
    assert.match(desktopPolicy, /camera=\(\)/);
    delete process.env.ASH_BUILD_DESKTOP;
    const hosted = await config.headers!();
    const hostedPolicy = hosted[0].headers.find(header => header.key === 'Permissions-Policy')!.value;
    assert.match(hostedPolicy, /microphone=\(\)/);
    assert.match(hostedPolicy, /display-capture=\(\)/);
  } finally {
    if (previous === undefined) delete process.env.ASH_BUILD_DESKTOP;
    else process.env.ASH_BUILD_DESKTOP = previous;
  }
});
