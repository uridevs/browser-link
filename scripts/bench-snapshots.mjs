// From the candidate checkout, with dependencies and Chrome already installed:
// packages/server/node_modules/.bin/tsx scripts/bench-snapshots.mjs [baseline-checkout]
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Cdp,
  launchChrome,
  removeDir,
  resolveChrome,
  stopChrome,
  waitChromeDevtools,
} from '../packages/e2e/src/lib.mjs';

const baseline = process.argv[2];
const checkouts = baseline ? [['baseline', baseline]] : [];
checkouts.push(['candidate', resolve(import.meta.dirname, '..')]);
const port = 0;
const chrome = launchChrome({ chromePath: resolveChrome(), port });
let cdp;
try {
  const version = await waitChromeDevtools(chrome, port, 'cdp-direct');
  console.log(
    version.Browser,
    '— median of 5 fresh-observer snapshots (1 warmup), max_interactive: 20',
  );
  cdp = await Cdp.open(version.webSocketDebuggerUrl);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  for (const [label, checkout] of checkouts) {
    const source = (name) =>
      pathToFileURL(resolve(checkout, 'packages/core/src/inpage', name + '.ts')).href;
    const { buildSnapshotJs } = await import(source('builders'));
    const { buildObserverInstallJs, buildObserverTeardownJs } = await import(source('observer'));
    const snapshot = buildSnapshotJs({ only_interactive: true, max_interactive: 20 });
    for (const count of [50, 500, 5000]) {
      const times = [];
      for (let i = 0; i < 6; i++) {
        const elapsed = await cdp.evaluate(
          `(() => {
          ${buildObserverTeardownJs()};
          document.body.innerHTML = Array.from({ length: ${count} }, (_, i) =>
            '<button id="button-' + i + '">Item ' + i + '</button>').join('');
          ${buildObserverInstallJs()};
          const start = performance.now();
          const result = ${snapshot};
          const elapsed = performance.now() - start;
          if (result.interactive.length !== 20 || result.truncated.interactive !== ${count} - 20 ||
              !result.snapshot_id || !result.interactive[0].ref) throw new Error('Bad snapshot');
          return elapsed;
        })()`,
          sessionId,
        );
        if (i > 0) times.push(elapsed);
      }
      times.sort((a, b) => a - b);
      console.log(`${label}, ${String(count)} buttons: ${times[2].toFixed(1)} ms`);
    }
  }
} finally {
  await stopChrome(chrome, cdp);
  cdp?.close();
  await removeDir(chrome.profile);
}
