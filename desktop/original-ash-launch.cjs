'use strict';

const { ORIGIN, navigationKind } = require('./policy.cjs');

// A fixed native action, accepted only while the owner workspace is loaded.
// No arbitrary URL, credentials or owner content crosses to the remote view.
function originalAshLaunchAllowed(url, sourceUrl, ready) {
  return ready === true && url === `${ORIGIN}/desktop/original-ash`
    && navigationKind(sourceUrl) === 'internal';
}

module.exports = { originalAshLaunchAllowed };
