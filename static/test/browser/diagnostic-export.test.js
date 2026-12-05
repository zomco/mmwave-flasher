import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser, killProcessTree, launchBrowser } from '../browser-harness.js';
import { connectCdp, waitForText } from '../cdp-client.js';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('simulated console downloads a diagnostic without a serial port', async () => {
  const executable = findBrowser();
  assert.ok(executable, 'set MWCP_CHROME or install Chrome/Chromium');
  const outDir = mkdtempSync(join(tmpdir(), 'mwcp-diagnostic-'));
  await runBounded(process.execPath, [fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url)), 'build', '--config', 'vite.console.config.js'], {
    cwd: root,
    env: { ...process.env, MWCP_CONSOLE_OUT: outDir },
    timeoutMs: 30000,
  });
  const server = await serve(outDir);
  const debugPort = await freePort();
  const profile = mkdtempSync(join(tmpdir(), 'mwcp-diagnostic-chrome-'));
  let browser = null;
  let socket = null;
  try {
    browser = await launchBrowser({
      executable,
      timeoutMs: 5000,
      args: [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--disable-extensions',
        `--user-data-dir=${profile}`,
        `--remote-debugging-port=${debugPort}`,
        '--remote-allow-origins=*',
        `http://127.0.0.1:${server.port}/console-browser.html`,
      ],
    });
    const page = await waitPage(debugPort, 5000);
    socket = connectCdp(page.webSocketDebuggerUrl, { openTimeoutMs: 3000, commandTimeoutMs: 1000 });
    await socket.send('Runtime.enable');
    await waitForText(socket, { timeoutMs: 8000, commandTimeoutMs: 1000, match: '连接设备' });
    await evaluate(socket, `(() => {
      window.__serialRequests = 0;
      if (navigator.serial && typeof navigator.serial.requestPort === 'function') {
        const original = navigator.serial.requestPort.bind(navigator.serial);
        navigator.serial.requestPort = (...args) => {
          window.__serialRequests += 1;
          return original(...args);
        };
      }
    })()`);
    await evaluate(socket, `(() => {
      window.__captured = [];
      const original = URL.createObjectURL;
      URL.createObjectURL = function(blob) {
        window.__captured.push(blob);
        return original.call(this, blob);
      };
    })()`);
    await click(socket, '诊断');
    await click(socket, '导出诊断摘要');
    const before = await captured(socket);
    assert.equal(before.diagnostic_format, 'connection-summary-1');
    assert.equal(before.build.status, 'unknown');
    assert.equal(before.build.commit, null);
    assert.equal(before.identity, null);
    assert.equal(before.connection.attempts.length, 0);
    assert.equal(JSON.stringify(before).includes('do-not-export'), false);
    assert.equal(await evaluate(socket, 'window.__serialRequests'), 0);

    await click(socket, '实时数据');
    await click(socket, '连接设备');
    await waitForText(socket, { timeoutMs: 5000, commandTimeoutMs: 1000, match: '模拟模式' });
    await evaluate(socket, `window.__mwcp.session.wifi = { ssid: 'lab', password: 'do-not-export' }`);
    await click(socket, '断开');
    await click(socket, '诊断');
    await click(socket, '导出诊断摘要');
    const after = await captured(socket);
    assert.equal(after.build.status, 'unknown');
    assert.equal(after.build.commit, null);
    assert.equal(after.simulation, true);
    assert.ok(after.connection.attempts.length >= 1);
    assert.equal(after.connection.attempts.at(-1).historical, true);
    assert.equal(typeof after.connection.attempts.at(-1).outcome, 'string');
    assert.equal(JSON.stringify(after).includes('do-not-export'), false);
    assert.equal(JSON.stringify(after).includes('mm-c48-r2'), false);
    assert.equal(await evaluate(socket, 'window.__serialRequests'), 0);
  } finally {
    socket?.close();
    if (browser) await browser.close();
    await server.close();
    assert.equal(launchBrowser.active(), 0);
  }
});

async function captured(cdp) {
  const text = await evaluate(cdp, `window.__captured.at(-1).text()`);
  return JSON.parse(text);
}

async function click(cdp, label) {
  const result = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent.includes(${JSON.stringify(label)}));
    if (!button) return 'missing';
    if (button.disabled) return 'disabled';
    button.click();
    return 'clicked';
  })()`);
  assert.equal(result, 'clicked', label);
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 4000);
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}

function runBounded(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      killProcessTree(child).finally(() => reject(new Error(`command timeout ${timeoutMs}\n${stderr}\n${stdout}`)));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} failed ${code}\n${stderr}\n${stdout}`));
    });
  });
}

function serve(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = join(dir, decodeURIComponent(url.pathname === '/' ? '/console-browser.html' : url.pathname));
    try {
      const body = await readFile(path);
      response.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end('missing');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitPage(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
      const page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (page) return page;
    } catch { /* browser still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('browser debug timeout');
}
