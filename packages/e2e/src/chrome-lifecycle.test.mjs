import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChrome, stopChrome, stopChromes, waitChromeDevtools, waitHttp } from './lib.mjs';

test('shutdown returns true for a graceful exit, including repeated cleanup', async (t) => {
  const profile = mkdtempSync(join(tmpdir(), 'bl-graceful-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const proc = { exitCode: null, signalCode: null };
  let exit;
  const ended = new Promise((resolve) => {
    exit = resolve;
  });
  const chrome = { proc, ended, profile };
  const cdp = {
    send(method) {
      if (method === 'Browser.close') {
        proc.exitCode = 0;
        exit();
      }
    },
    close() {},
  };
  assert.equal(await stopChrome(chrome, cdp), true);
  assert.equal(existsSync(profile), false);
  assert.equal(await stopChrome(chrome), true);
});

test(
  'shutdown verifies a forced exit before removing only its own profile',
  {
    skip: process.platform === 'win32',
    timeout: 15_000,
  },
  async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'bl-fake-chrome-'));
    const other = join(fixture, 'unowned');
    const executable = join(fixture, 'fake-browser');
    writeFileSync(other, 'keep');
    writeFileSync(executable, '#!/usr/bin/env node\nsetInterval(() => {}, 1_000);\n', {
      mode: 0o700,
    });
    const chrome = launchChrome({ chromePath: executable, port: 0 });
    try {
      const graceful = await stopChrome(chrome, { send: () => new Promise(() => {}), close() {} });
      assert.equal(graceful, false);
      assert.equal(chrome.proc.signalCode, 'SIGKILL');
      assert.equal(existsSync(chrome.profile), false);
      assert.equal(existsSync(other), true);
    } finally {
      if (chrome.proc.exitCode === null && chrome.proc.signalCode === null) {
        await new Promise((resolve) => {
          chrome.proc.once('exit', resolve);
          chrome.proc.kill('SIGKILL');
        });
      }
      rmSync(chrome.profile, { recursive: true, force: true });
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);

test(
  'cleanup goes on after a browser whose exit is not confirmed, and retains its profile',
  { timeout: 20_000 },
  async (t) => {
    const stuckProfile = mkdtempSync(join(tmpdir(), 'bl-stuck-'));
    const gracefulProfile = mkdtempSync(join(tmpdir(), 'bl-graceful-'));
    t.after(() => {
      rmSync(stuckProfile, { recursive: true, force: true });
      rmSync(gracefulProfile, { recursive: true, force: true });
    });
    // A process that ignores the kill: no PID to address and it never exits.
    const stuck = {
      proc: { exitCode: null, signalCode: null, kill() {} },
      detached: false,
      ended: new Promise(() => {}),
      profile: stuckProfile,
    };
    const proc = { exitCode: null, signalCode: null };
    let exit;
    const graceful = {
      proc,
      ended: new Promise((resolve) => {
        exit = resolve;
      }),
      profile: gracefulProfile,
    };
    const cdp = {
      send() {
        proc.exitCode = 0;
        exit();
      },
      close() {},
    };
    const failures = await stopChromes([
      [stuck, undefined],
      [undefined, undefined],
      [graceful, cdp],
    ]);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].profile, stuckProfile);
    assert.match(failures[0].error.message, /Chrome exit was not confirmed; profile retained/);
    assert.equal(existsSync(stuckProfile), true);
    assert.equal(existsSync(gracefulProfile), false);
    await assert.rejects(stopChrome(stuck), /Chrome exit was not confirmed; profile retained/);
  },
);

test('spawn errors fail readiness and release the owned profile', { timeout: 5000 }, async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'bl-fake-chrome-'));
  const signal = AbortSignal.timeout(2000);
  const chrome = launchChrome({ chromePath: join(fixture, 'missing-browser'), port: 0 });
  try {
    await assert.rejects(waitChromeDevtools(chrome, 0, 'extension', { signal }), /ENOENT/);
    await stopChrome(chrome);
    assert.equal(existsSync(chrome.profile), false);
  } finally {
    rmSync(chrome.profile, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('only contract launches omit extension debugging flags', async () => {
  const { contractLaunchOptions } = await import('./lib.mjs');
  for (const [options, enabled] of [
    [{}, true],
    [contractLaunchOptions(), false],
  ]) {
    const chrome = launchChrome({ chromePath: process.execPath, port: 0, ...options });
    try {
      const args = chrome.proc.spawnargs;
      assert.equal(args.includes('--enable-unsafe-extension-debugging'), enabled);
      assert.equal(args.includes('--silent-debugger-extension-api'), enabled);
      assert.ok(args.includes('--remote-debugging-port=0'));
    } finally {
      await stopChrome(chrome);
    }
    assert.equal(existsSync(chrome.profile), false);
  }
});

test('contract Chrome preserves sandbox opt-in and foreground signals', async (t) => {
  const { contractLaunchOptions } = await import('./lib.mjs');
  for (const value of [undefined, '0', '1']) {
    const opts = contractLaunchOptions({ CI: 'true', E2E_NO_SANDBOX: value });
    assert.equal(opts.noSandbox, value === '1');
    assert.equal(opts.detached, false);
  }
  const { createServer } = await import('node:http');
  const server = createServer((_, res) => res.end('{"webSocketDebuggerUrl":"ws://localhost"}'));
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const log = t.mock.method(console, 'log', () => {});
  await waitChromeDevtools({}, server.address().port, 'contract', { budgetMs: 2000, quiet: true });
  assert.equal(log.mock.callCount(), 0);
});

test('ordinary HTTP polling follows redirects but DevTools does not', async (t) => {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    if (req.url === '/healthy') return res.end('{"ready":true}');
    res.writeHead(302, { Location: '/healthy' }).end();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = server.address().port;
  const endpoint = 'http://127.0.0.1:' + port + '/json/version';
  assert.deepEqual(await waitHttp(endpoint, 1000), { ready: true });
  const chrome = { proc: { exitCode: null, signalCode: null }, stderr: '' };
  await assert.rejects(
    waitChromeDevtools(chrome, port, 'bench', { budgetMs: 200, quiet: true }),
    /timeout/,
  );
});

test('DevTools matches the private profile without relying on stderr', async (t) => {
  const { createServer } = await import('node:http');
  const profile = mkdtempSync(join(tmpdir(), 'bl-readiness-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  let path = '/devtools/browser/other';
  const server = createServer((_, res) => {
    res.end(JSON.stringify({ webSocketDebuggerUrl: origin + path }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = server.address().port;
  const origin = 'ws://127.0.0.1:' + port;
  const chrome = {
    profile,
    proc: { exitCode: null, signalCode: null },
    ended: new Promise(() => {}),
    stderr: 'DevTools listening on ' + origin + path,
  };
  writeFileSync(join(profile, 'DevToolsActivePort'), port + '\r\n/devtools/browser/owned');
  const ready = (port, budgetMs) =>
    waitChromeDevtools(chrome, port, 'bench', { budgetMs, quiet: true });
  await assert.rejects(ready(port, 200), /timeout/);
  path = '/devtools/browser/owned';
  for (const stderr of ['', 'x'.repeat(65536)]) {
    chrome.stderr = stderr;
    assert.equal((await ready(0, 1000)).webSocketDebuggerUrl, origin + path);
  }
});

test('fixed DevTools ports work without a discovery file but cannot redirect to another port', async (t) => {
  const { createServer } = await import('node:http');
  const profile = mkdtempSync(join(tmpdir(), 'bl-fixed-port-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  let url;
  const server = createServer((_, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: url })));
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = server.address().port;
  const chrome = {
    profile,
    launchPort: port,
    proc: { pid: process.pid, exitCode: null, signalCode: null },
    stderr: '',
  };
  const ready = (budgetMs) => waitChromeDevtools(chrome, port, 'bench', { budgetMs, quiet: true });
  url = 'ws://127.0.0.1:' + port + '/devtools/browser/fixed';
  assert.equal((await ready(5000)).webSocketDebuggerUrl, url);
  chrome.launchPort = 0;
  await assert.rejects(ready(200), (error) =>
    error.message.startsWith('timeout waiting for http://127.0.0.1:' + port + '/json/version '),
  );
  chrome.launchPort = port;
  url = 'ws://127.0.0.1:' + (port === 9000 ? 9001 : 9000) + '/devtools/browser/other';
  await assert.rejects(ready(200), /timeout/);
});

test(
  'fixed ports reject a live listener owned by another process',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { createServer } = await import('node:http');
    const server = createServer((_, res) =>
      res.end(
        JSON.stringify({
          webSocketDebuggerUrl:
            'ws://127.0.0.1:' + server.address().port + '/devtools/browser/foreign',
        }),
      ),
    );
    server.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const port = server.address().port;
    const dir = mkdtempSync(join(tmpdir(), 'bl-fixed-owner-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const chromePath = join(dir, 'fake-browser');
    writeFileSync(chromePath, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', {
      mode: 0o700,
    });
    const chrome = launchChrome({ chromePath, port });
    try {
      await assert.rejects(
        waitChromeDevtools(chrome, port, 'bench', { budgetMs: 350, quiet: true }),
        /timeout/,
      );
      assert.ok(server.listening);
    } finally {
      await stopChrome(chrome);
    }
  },
);
