import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { readFile, mkdir, writeFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser, killProcessTree, launchBrowser } from '../browser-harness.js';
import { connectCdp, waitForText } from '../cdp-client.js';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('production app connects, saves, and keeps one port owner', async () => {
  const executable = findBrowser();
  assert.ok(executable, 'set MWCP_CHROME or install Chrome/Chromium');
  const outDir = mkdtempSync(join(tmpdir(), 'mwcp-app-'));
  await runBounded(process.execPath, [fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url)), 'build', '--config', 'vite.app.config.js'], {
    cwd: root,
    env: { ...process.env, MWCP_APP_OUT: outDir },
    timeoutMs: 40000,
  });
  await cp(join(root, 'device-artwork'), join(outDir, 'device-artwork'), {recursive:true});
  const server = await serve(outDir);
  const debugPort = await freePort();
  const profile = mkdtempSync(join(tmpdir(), 'mwcp-app-chrome-'));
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
        `http://127.0.0.1:${server.port}/app-browser.html`,
      ],
    });
    const page = await waitPage(debugPort, 5000);
    socket = connectCdp(page.webSocketDebuggerUrl, { openTimeoutMs: 3000, commandTimeoutMs: 1000 });
    await socket.send('Runtime.enable');
    // Keep animation assertions independent of the host accessibility setting.
    await socket.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
    await socket.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await waitForText(socket, { timeoutMs: 8000, commandTimeoutMs: 1000, match: '模拟页面。不是系统串口授权框' });
    await waitForText(socket, { timeoutMs: 8000, commandTimeoutMs: 1000, match: '选择雷达' });
    const focused = await evaluate(socket, `(() => {
      const button = document.querySelector('#diy button');
      if (!button) return 'missing';
      button.focus();
      return document.activeElement === button ? document.activeElement.tagName : 'unfocused';
    })()`);
    assert.equal(focused, 'BUTTON');
    await socket.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // Console connection has no dependency on an installer model or board selection.
    // While the native chooser is pending (and after cancellation), all tabs
    // share the prompt and must not mount controls or trigger network reads.
    await evaluate(socket, `window.__mwcp.serial.mode = 'cancel'; window.__mwcp.serial.beforeGrant = () => new Promise(resolve => { window.__releaseChooser = resolve; })`);
    await clickExact(socket, '连接设备');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '正在连接设备' });
    for (const tab of ['实时', '配置', '网络', '诊断']) {
      await clickExact(socket, tab);
      assert.equal(await evaluate(socket, `!!document.querySelector('#console [data-testid="connection-prompt"]')`), true);
      assert.equal(await evaluate(socket, `document.querySelector('#console [role="tabpanel"]').querySelectorAll('button, input, details').length`), 0);
    }
    await evaluate(socket, 'window.__releaseChooser()');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '已取消选择端口' });
    assert.equal(await evaluate(socket, `!!document.querySelector('#console [data-testid="connection-prompt"]')`), true);
    const cancelState = await evaluate(socket, `(() => {
      const consoleEl = document.querySelector('#console');
      const hasMwcp = Boolean(consoleEl && consoleEl.textContent.includes('MWCP 1.0'));
      const hasDisconnect = [...document.querySelectorAll('#console button')].some((item) => item.textContent.trim() === '断开');
      return { hasMwcp, hasDisconnect };
    })()`);
    assert.equal(cancelState.hasMwcp, false);
    assert.equal(cancelState.hasDisconnect, false);
    assert.equal(await evaluate(socket, 'window.__mwcp.port.openCalls'), 0);
    await evaluate(socket, `window.__mwcp.serial.mode = 'ok'; window.__mwcp.serial.beforeGrant = null`);
    await clickExact(socket, '连接设备');
    await waitConsoleLiveReady(socket, 8000);
    await clickExact(socket, '断开');
    await waitConsole(socket, '连接设备');
    await click(socket, 'R60ABD1');
    const cards = await evaluate(socket, `(() => ({
      tags: [...document.querySelector('.radar-card.is-selected').querySelectorAll('.device-badge')].map(el=>el.textContent),
      filters: [...document.querySelector('#diy .picker-toolbar').querySelectorAll('button')].map(el=>el.textContent),
      descriptions: document.querySelectorAll('.radar-card p').length,
      specCount: document.querySelectorAll('[data-testid="radar-specifications"]').length,
      inSidebar: !!document.querySelector('[data-testid="diy-sidebar"] > [data-testid="radar-specifications"]'),
      heights: [...document.querySelectorAll('.radar-card')].map(el=>el.getBoundingClientRect().height),
      shape: document.querySelector('.radar-spec-scene').dataset.shape,
      period: getComputedStyle(document.querySelector('.radar-spec-scan')).animationDuration,
    }))()`);
    assert.deepEqual(cards.tags, ['2D','心率','呼吸频率','睡眠']);
    assert.deepEqual(cards.filters,['全部','1D','2D']);
    assert.equal(cards.descriptions,0);
    assert.equal(cards.specCount,1);
    assert.equal(cards.inSidebar,true);
    assert.ok(Math.max(...cards.heights)-Math.min(...cards.heights)<2);
    assert.equal(cards.shape,'cone');
    assert.equal(cards.period,'2s');
    const tallImage = await evaluate(socket, `new Promise(resolve => {
      const card = document.querySelector('.radar-card');
      const before = card.getBoundingClientRect().height;
      const img = document.createElement('img');
      img.onload = () => {
        const after = card.getBoundingClientRect().height;
        const contained = getComputedStyle(img).objectFit;
        img.remove();
        resolve({before, after, contained});
      };
      img.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="800"><rect width="40" height="800" fill="green"/></svg>');
      card.querySelector('.radar-card-image').appendChild(img);
    })`);
    assert.equal(tallImage.before,tallImage.after);
    assert.equal(tallImage.contained,'contain');
    const artwork = await evaluate(socket, `Promise.all([...document.querySelectorAll('.radar-card img')].map(async img => {
      await img.decode();
      return {src: img.getAttribute('src'), width: img.naturalWidth, height: img.naturalHeight};
    }))`);
    assert.equal(artwork.length, 11);
    assert.ok(artwork.every(img => img.src.endsWith('.svg') && img.width > 0 && Math.abs(img.width / img.height - 4 / 3) < 0.01));
    await screenshotDiy(socket, 'radar-cards-desktop');
    await evaluate(socket, `document.documentElement.classList.add('dark')`);
    await screenshotDiy(socket, 'radar-cards-desktop-dark');
    await evaluate(socket, `document.documentElement.classList.remove('dark')`);
    await evaluate(socket, `new Promise(resolve => {
      const img = document.querySelector('.radar-card img');
      img.addEventListener('error', () => requestAnimationFrame(() => resolve(true)), {once:true});
      img.src = 'data:image/svg+xml,invalid';
    })`);
    assert.equal(await evaluate(socket, `(() => {
      const card = document.querySelector('.radar-card');
      return !!card.querySelector('.radar-card-image svg') && !card.querySelector('.radar-card-image img');
    })()`), true);
    await screenshotDiy(socket, 'radar-artwork-fallback');
    await clickExact(socket,'1D');
    assert.equal(await evaluate(socket, `[...document.querySelectorAll('.radar-card')].every(el=>el.querySelector('.device-badge').textContent==='1D')`),true);
    await click(socket,'LD2410B');
    assert.equal(await evaluate(socket, `document.querySelector('.radar-spec-scene').dataset.shape`),'fan');
    await screenshotDiy(socket, 'radar-fan-desktop');
    await socket.send('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:1,mobile:true});
    assert.equal(await evaluate(socket, 'document.documentElement.scrollWidth <= window.innerWidth'),true);
    await screenshotDiy(socket, 'radar-fan-mobile');
    await click(socket,'LD2412');
    assert.equal(await evaluate(socket, `document.querySelector('.radar-spec-scene').dataset.angle`),'150');
    assert.match(await evaluate(socket, `document.querySelector('[data-testid="diy-sidebar"] [data-testid="optional-pins"]').textContent`),/3V3.*悬空/);
    assert.equal(await evaluate(socket, `(() => {
      const svg = document.querySelector('.radar-spec-scene');
      return [...svg.querySelectorAll('path')].every(p => {
        const b = p.getBBox(); return b.x >= 0 && b.y >= 0 && b.x+b.width <= 320 && b.y+b.height <= 250;
      });
    })()`),true);
    await screenshotDiy(socket,'ld2412-fan-mobile');
    await socket.send('Emulation.setDeviceMetricsOverride', {width:1280,height:900,deviceScaleFactor:1,mobile:false});
    await clickExact(socket,'2D');
    await click(socket,'LD2450');
    assert.equal(await evaluate(socket, `document.querySelector('.radar-card.is-selected img').complete && document.querySelector('.radar-card.is-selected img').naturalWidth > 0`),true);
    assert.match(await evaluate(socket, `document.querySelector('[data-testid="diy-sidebar"] [data-testid="optional-pins"]').textContent`), /PA9.*V2.05/);
    await screenshotDiy(socket, 'ld2450-concept-light');
    await evaluate(socket, `document.documentElement.classList.add('dark')`);
    await screenshotDiy(socket, 'ld2450-concept-dark');
    await evaluate(socket, `document.documentElement.classList.remove('dark')`);
    await click(socket,'LD2452');
    assert.equal(await evaluate(socket, `document.querySelector('.radar-spec-scene').dataset.periodMs`),'100');
    await screenshotDiy(socket, 'radar-cone-desktop');
    await socket.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    assert.equal(await evaluate(socket, `getComputedStyle(document.querySelector('.radar-spec-scan')).animationName`),'none');
    await socket.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
    await clickExact(socket,'全部');
    await click(socket,'R60ABD1');
    await click(socket, '继续');
    await click(socket, 'ESP32-C3 Super Mini');
    assert.equal(await evaluate(socket, `document.querySelectorAll('#diy input[type="checkbox"]').length`), 0);
    assert.equal(await evaluate(socket, `document.querySelectorAll('#diy .step-nav button').length`), 3);
    await click(socket, '继续');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '烧录固件' });
    assert.doesNotMatch(await text(socket), /烧录成功/);
    const opensBefore = await evaluate(socket, 'window.__mwcp.port.openCalls');
    await screenshotDiy(socket, 'flash-console-handoff');
    await evaluate(socket, `document.querySelector('[data-testid="open-console-after-flash"]').click()`);
    assert.equal(await evaluate(socket, 'location.hash'), '#console');
    assert.equal(await evaluate(socket, 'window.__mwcp.port.openCalls'), opensBefore, 'navigation must not open a device');

    await clickExact(socket, '连接设备');
    const connected = await waitConsoleLiveReady(socket, 8000);
    assert.match(connected, /R60ABD1/);
    assert.match(connected, /关闭安装窗口不等于端口已经释放/);
    const held = await flashState(socket);
    assert.equal(held.disabled, true);
    const sample = await evaluate(socket, `(() => {
      const now = Date.now();
      const body = window.__mwcp.observation('zero');
      body.presence.sample_ms = now;
      body.targets_ms = now;
      body.sent_ms = now;
      body.targets[0].position_ms = now;
      window.__mwcp.device.emitTelemetry(body);
      return 'sent';
    })()`);
    assert.equal(sample, 'sent');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '报告有人' });

    // Once connected, ordinary telemetry must not pull the user back to Live after a manual tab switch.
    await clickExact(socket, '诊断');
    assert.equal(await evaluate(socket, `(() => {
      const tab = document.querySelector('#console [role="tab"][aria-selected="true"]');
      return tab ? tab.textContent.trim() : '';
    })()`), '诊断');
    assert.equal(await evaluate(socket, `!!document.querySelector('#console [data-testid="observation-recording"]')`), true);
    await evaluate(socket, `(() => {
      const now = Date.now();
      const body = window.__mwcp.observation('empty');
      body.source_seq = 41;
      body.presence.sample_ms = now;
      body.targets_ms = now;
      body.sent_ms = now;
      window.__mwcp.device.emitTelemetry(body);
    })()`);
    await waitConsolePresence(socket, '报告无人', 3000);
    const afterEmptyState = await evaluate(socket, `(() => ({
      selectedTab: document.querySelector('#console [role="tab"][aria-selected="true"]')?.textContent?.trim() || '',
      hasDiagRecording: Boolean(document.querySelector('#console [data-testid="observation-recording"]')),
      hasLiveMetrics: Boolean(document.querySelector('#console [role="tabpanel"] [data-testid="live-metrics"]')),
    }))()`);
    assert.equal(afterEmptyState.selectedTab, '诊断');
    assert.equal(afterEmptyState.hasDiagRecording, true);
    assert.equal(afterEmptyState.hasLiveMetrics, false);
    await evaluate(socket, `(() => {
      const now = Date.now();
      const body = window.__mwcp.observation('zero');
      body.source_seq = 42;
      body.presence.sample_ms = now;
      body.targets_ms = now;
      body.sent_ms = now;
      body.targets[0].position_ms = now;
      body.gates = { engineering_mode: true, move: [40, 12], still: [10, 5], move_threshold: [50, 50], still_threshold: [25, 25], sample_ms: now };
      window.__mwcp.device.emitTelemetry(body);
    })()`);
    await waitConsolePresence(socket, '报告有人', 3000);
    assert.equal(await evaluate(socket, `document.querySelector('#console [role="tab"][aria-selected="true"]')?.textContent?.trim()`), '诊断');
    assert.equal(await evaluate(socket, `Boolean(document.querySelector('#console [data-testid="observation-recording"]'))`), true);

    await clickExact(socket, '实时');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '距离门工程数据' });
    assert.equal(await evaluate(socket, `document.querySelector('#console [data-testid="gate-energy"]')?.getAttribute('data-energy-state')`), 'live');
    await evaluate(socket, `(() => {
      const now = Date.now();
      const body = window.__mwcp.observation('zero');
      body.source_seq = 43;
      body.presence.sample_ms = now;
      body.targets_ms = now;
      body.sent_ms = now;
      body.targets[0].position_ms = now;
      body.gates = { engineering_mode: true, move: [88, 77], still: [66, 55], move_threshold: [50, 50], still_threshold: [25, 25], sample_ms: now - 10000 };
      window.__mwcp.device.emitTelemetry(body);
    })()`);
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '能量已过期' });
    assert.equal(await evaluate(socket, `document.querySelector('#console [data-testid="gate-energy"]')?.getAttribute('data-energy-state')`), 'stale');
    assert.equal(await evaluate(socket, `document.querySelector('#console [data-testid="gate-energy"]')?.textContent?.includes('88/50')`), false);
    await clickExact(socket, '诊断');

    await clickExact(socket, '配置');
    await setField(socket, 'X 位置 (', '31');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '将写入的变化' });
    const onlyX = await evaluate(socket, `[...document.querySelectorAll('#console li code')].map((item) => item.textContent).join(',')`);
    assert.equal(onlyX, 'install.x_cm');
    await click(socket, '在设备上验证');
    await waitEnabled(socket, '保存到设备');
    await click(socket, '保存到设备');
    await waitForText(socket, { timeoutMs: 5000, commandTimeoutMs: 1000, match: '已保存并读回' });
    const saved = await evaluate(socket, `(() => ({
      x: window.__mwcp.device.config['install.x_cm'],
      writes: window.__mwcp.device.writeCount,
    }))()`);
    assert.equal(saved.x, 31);
    assert.equal(saved.writes, 1);

    await evaluate(socket, 'window.__mwcp.port.closeDelay = 400');
    await clickExact(socket, '断开');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '正在释放端口' });
    await waitConsole(socket, '连接设备');
    await clickExact(socket, '实时');
    await waitForText(socket, { timeoutMs: 5000, commandTimeoutMs: 1000, match: '历史样本' });
    const released = await text(socket);
    assert.match(released, /已过期/);
    assert.doesNotMatch(released, /报告无人/);
    assert.doesNotMatch(released, /正在释放端口/);
    await evaluate(socket, 'window.__mwcp.port.closeDelay = 0');

    await evaluate(socket, `window.__mwcp.device.bumpExternal('install.y_cm', 88)`);
    await clickExact(socket, '连接设备');
    await waitConsoleLiveReady(socket, 8000);
    await clickExact(socket, '配置');
    let adopted = await readFields(socket);
    for (let i = 0; i < 30 && adopted.y !== '88'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      adopted = await readFields(socket);
    }
    assert.equal(adopted.x, '31');
    assert.equal(adopted.y, '88');
    await setField(socket, 'X 位置 (', '32');
    const dirty = await evaluate(socket, `[...document.querySelectorAll('#console li code')].map((item) => item.textContent).join(',')`);
    assert.equal(dirty, 'install.x_cm');
    await clickExact(socket, '断开');
    await waitConsole(socket, '连接设备');
    await evaluate(socket, `window.__mwcp.device.bumpExternal('install.y_cm', 77)`);
    await clickExact(socket, '连接设备');
    await waitConsoleLiveReady(socket, 8000);
    await clickExact(socket, '配置');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '设备配置已被其他入口修改' });
    const kept = await readFields(socket);
    assert.equal(kept.x, '32');
    assert.equal(kept.y, '88');
    const saveDisabled = await evaluate(socket, `(() => {
      const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '保存到设备');
      return button ? button.disabled : 'missing';
    })()`);
    assert.equal(saveDisabled, true);
    await click(socket, '重新读取设备');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '待命' });
    const reloaded = await readFields(socket);
    assert.equal(reloaded.x, '31');
    assert.equal(reloaded.y, '77');
    const afterReload = await text(socket);
    assert.doesNotMatch(afterReload, /设备配置已被其他入口修改/);
    await setField(socket, 'X 位置 (', '34');
    await click(socket, '在设备上验证');
    await waitEnabled(socket, '保存到设备');
    await click(socket, '保存到设备');
    await waitForText(socket, { timeoutMs: 5000, commandTimeoutMs: 1000, match: '已保存并读回' });
    const second = await evaluate(socket, `(() => ({
      x: window.__mwcp.device.config['install.x_cm'],
      y: window.__mwcp.device.config['install.y_cm'],
      writes: window.__mwcp.device.writeCount,
    }))()`);
    assert.equal(second.x, 34);
    assert.equal(second.y, 77);
    assert.equal(second.writes, 2);

    const closesBeforeFail = await evaluate(socket, 'window.__mwcp.port.closeCalls');
    await evaluate(socket, 'window.__mwcp.port.failClose = true');
    await clickExact(socket, '断开');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '端口关闭失败，仍然占用' });
    const failed = await flashState(socket);
    assert.equal(failed.disabled, true);
    assert.match(await text(socket), /仍然被 USB 调试占用/);
    const stillDisconnect = await evaluate(socket, `(() => {
      const connect = [...document.querySelectorAll('#console button')].find((item) => item.textContent.includes('连接设备'));
      const disconnect = [...document.querySelectorAll('#console button')].find((item) => item.textContent.includes('断开'));
      return { connect: connect ? connect.textContent : '', disconnect: disconnect ? disconnect.disabled : 'missing' };
    })()`);
    assert.equal(stillDisconnect.connect, '');
    assert.equal(stillDisconnect.disconnect, false);
    await evaluate(socket, 'window.__mwcp.port.failClose = false');
    await clickExact(socket, '断开');
    await waitConsole(socket, '连接设备');
    const closesAfter = await evaluate(socket, 'window.__mwcp.port.closeCalls');
    assert.equal(closesAfter, closesBeforeFail + 2);

    const opensBeforeDialog = await evaluate(socket, 'window.__mwcp.port.openCalls');
    const requests = await evaluate(socket, 'window.__mwcp.serial.requestCount');
    await evaluate(socket, `(() => {
      const dialog = document.createElement('ewt-install-dialog');
      document.body.appendChild(dialog);
      return dialog.tagName;
    })()`);
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '安装窗口正占用 USB 口' });
    const blocked = await evaluate(socket, `(() => {
      const button = [...document.querySelectorAll('#console button')].find((item) => item.textContent.includes('连接设备'));
      return button ? button.disabled : 'missing';
    })()`);
    assert.equal(blocked, true);
    assert.equal(await evaluate(socket, 'window.__mwcp.serial.requestCount'), requests);
    await evaluate(socket, `document.querySelector('ewt-install-dialog').remove()`);
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '安装窗口已关闭' });
    const manual = await evaluate(socket, `(() => {
      const button = [...document.querySelectorAll('#console button')].find((item) => item.textContent.includes('连接设备'));
      return button ? button.disabled : 'missing';
    })()`);
    assert.equal(manual, false);
    assert.equal(await evaluate(socket, 'window.__mwcp.port.openCalls'), opensBeforeDialog);

    const opens = await evaluate(socket, 'window.__mwcp.port.openCalls');
    await evaluate(socket, `window.__mwcp.serial.mode = 'cancel'`);
    await clickExact(socket, '连接设备');
    await waitForText(socket, { timeoutMs: 3000, commandTimeoutMs: 1000, match: '已取消选择端口' });
    assert.equal(await evaluate(socket, 'window.__mwcp.port.openCalls'), opens);
    assert.equal(await evaluate(socket, 'window.__mwcp.serial.requestCount'), requests + 1);
    assert.doesNotMatch(await text(socket), /烧录成功/);
    assert.equal(await evaluate(socket, 'window.__mwcp.simulation'), true);
  } finally {
    if (socket) socket.close();
    if (browser) await browser.close();
    await server.close();
  }
});

async function waitEnabled(cdp, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = await evaluate(cdp, `(() => {
      const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === ${JSON.stringify(label)});
      if (!button) return 'missing';
      return button.disabled ? 'disabled' : 'enabled';
    })()`);
    if (last === 'enabled') return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`button stayed disabled ${label} ${last}`);
}

async function waitConsole(cdp, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = await evaluate(cdp, `(() => {
      const button = [...document.querySelectorAll('#console button')].find((item) => item.textContent.trim() === ${JSON.stringify(label)});
      if (!button) return 'missing';
      if (button.disabled) return 'disabled';
      return 'ready';
    })()`);
    if (last === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`console button not ready ${label} ${last}`);
}

async function waitConsoleLiveReady(cdp, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await evaluate(cdp, `(() => {
      const consoleEl = document.querySelector('#console');
      const selectedTab = document.querySelector('#console [role="tab"][aria-selected="true"]')?.textContent?.trim() || 'none';
      const hasPrompt = Boolean(document.querySelector('#console [data-testid="connection-prompt"]'));
      const hasLiveMetrics = Boolean(document.querySelector('#console [role="tabpanel"] [data-testid="live-metrics"]'));
      const controllerReady = document.querySelector('#console [data-layer="controller"]')?.getAttribute('data-good') === 'true';
      const text = consoleEl ? consoleEl.textContent : '';
      const hasMwcp = text.includes('MWCP 1.0');
      const statusTexts = [...document.querySelectorAll('#console [role="status"]')].map((el) => el.textContent.trim()).filter(Boolean);
      return {
        selectedTab,
        hasPrompt,
        hasLiveMetrics,
        controllerReady,
        hasMwcp,
        statusTexts,
        ready: hasMwcp && !hasPrompt && selectedTab === '实时' && hasLiveMetrics && controllerReady,
        bodyText: document.body ? document.body.textContent : '',
      };
    })()`);
    if (last && last.ready) return last.bodyText;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const summary = last ? {
    selectedTab: last.selectedTab,
    hasPrompt: last.hasPrompt,
    hasLiveMetrics: last.hasLiveMetrics,
    controllerReady: last.controllerReady,
    hasMwcp: last.hasMwcp,
    statusTexts: last.statusTexts,
  } : { state: 'no_eval_result' };
  throw new Error(`console live tab did not settle within ${timeoutMs}ms: ${JSON.stringify(summary)}`);
}

async function waitConsolePresence(cdp, expectedLabel, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await evaluate(cdp, `(() => {
      const stackLabel = document.querySelector('#console [data-testid="device-stack"] svg')?.getAttribute('aria-label') || '';
      const selectedTab = document.querySelector('#console [role="tab"][aria-selected="true"]')?.textContent?.trim() || 'none';
      return { stackLabel, selectedTab, matched: stackLabel.includes(${JSON.stringify(expectedLabel)}) };
    })()`);
    if (last && last.matched) return last;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`console presence label '${expectedLabel}' did not appear within ${timeoutMs}ms: ${JSON.stringify(last)}`);
}

async function screenshotDiy(cdp, name) {
  if (!process.env.MWCP_SCREENSHOT_DIR) return;
  await mkdir(process.env.MWCP_SCREENSHOT_DIR, {recursive:true});
  const clip = await evaluate(cdp, `(() => {
    const r = document.querySelector('#diy').getBoundingClientRect();
    return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:1};
  })()`);
  const result = await cdp.send('Page.captureScreenshot', {format:'png',captureBeyondViewport:true,clip});
  await writeFile(join(process.env.MWCP_SCREENSHOT_DIR,name+'.png'),Buffer.from(result.data,'base64'));
}

async function click(cdp, label) {
  if (label === '在设备上验证') await evaluate(cdp, `(() => { const el = [...document.querySelectorAll('summary')].find((el) => el.textContent === '更多操作'); if (el && !el.parentElement.open) el.click(); })()`);
  const result = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent.includes(${JSON.stringify(label)}));
    if (!button) return 'missing';
    if (button.disabled) return 'disabled';
    button.click();
    return 'clicked';
  })()`);
  assert.equal(result, 'clicked', label);
}

async function clickExact(cdp, label) {
  const result = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === ${JSON.stringify(label)});
    if (!button) return 'missing';
    if (button.disabled) return 'disabled';
    button.click();
    return 'clicked';
  })()`);
  assert.equal(result, 'clicked', label);
}

async function setField(cdp, label, value) {
  const result = await evaluate(cdp, `(() => {
    const field = [...document.querySelectorAll('#console label')].find((item) => item.textContent.trim().startsWith(${JSON.stringify(label)}));
    if (!field) return 'missing';
    const input = field.querySelector('input');
    if (!input || input.disabled) return input ? 'disabled' : 'missing-input';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
  assert.equal(result, value, label);
}

function readFields(cdp) {
  return evaluate(cdp, `(() => {
    const value = (label) => {
      const field = [...document.querySelectorAll('#console label')].find((item) => item.textContent.trim().startsWith(label));
      return field && field.querySelector('input') ? field.querySelector('input').value : 'missing';
    };
    return { x: value('X 位置 ('), y: value('Y 位置 (') };
  })()`);
}

function flashState(cdp) {
  return evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent.includes('连接设备并烧录'));
    return { disabled: button ? button.disabled : 'missing' };
  })()`);
}

function text(cdp) {
  return evaluate(cdp, 'document.body ? document.body.innerText : ""');
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, 4000);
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
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} failed ${code}\n${stderr}\n${stdout}`));
    });
  });
}

function serve(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
  const sockets = new Set();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = join(dir, decodeURIComponent(url.pathname === '/' ? '/app-browser.html' : url.pathname));
    try {
      const body = await readFile(path);
      response.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end('missing');
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close() {
        for (const socket of sockets) socket.destroy();
        return new Promise((done) => {
          const timer = setTimeout(done, 500);
          server.close(() => {
            clearTimeout(timer);
            done();
          });
        });
      },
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
  let last = 'none';
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) }).then((response) => {
        if (!response.ok) throw new Error(String(response.status));
        return response.json();
      });
      const page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (page) return page;
      last = 'no page';
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`browser debug timeout ${last}`);
}

test('mounted RadarParamsPanel solves R6-01 consecutive saves, async edit preservation, conflict detection, and R6-02/R6-03 recovery in real DOM', async () => {
  const executable = findBrowser();
  assert.ok(executable, 'set MWCP_CHROME or install Chrome/Chromium');
  const outDir = mkdtempSync(join(tmpdir(), 'mwcp-radar-app-'));
  await runBounded(process.execPath, [fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url)), 'build', '--config', 'vite.app.config.js'], {
    cwd: root,
    env: { ...process.env, MWCP_APP_OUT: outDir },
    timeoutMs: 40000,
  });
  await cp(join(root, 'device-artwork'), join(outDir, 'device-artwork'), { recursive: true });
  const server = await serve(outDir);
  const debugPort = await freePort();
  const profile = mkdtempSync(join(tmpdir(), 'mwcp-radar-chrome-'));
  let browser = null;
  let socket = null;
  const waitCond = async (expr, timeoutMs, label) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const val = await evaluate(socket, expr);
      if (val) return val;
      await new Promise((r) => setTimeout(r, 60));
    }
    const diag = await evaluate(socket, `(() => ({
      tab: document.querySelector('#console [role="tab"][aria-selected="true"]')?.textContent?.trim(),
      status: document.querySelector('[data-radar-params-state]')?.textContent,
      conflict: document.querySelector('[data-testid="radar-conflict-banner"]')?.textContent || null,
      unknown: document.querySelector('[data-testid="radar-unknown-banner"]')?.textContent || null,
      saveDisabled: [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '写入并验证参数')?.disabled ?? null,
      gate3: document.querySelector('input[data-radar-gate="move.3"]')?.value ?? null,
    }))()`);
    throw new Error(`timeout waiting for ${label}; state=${JSON.stringify(diag)}`);
  };
  const clickBtn = async (label, timeoutMs = 4000) => {
    await waitCond(
      `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled))`,
      timeoutMs,
      `button "${label}" enabled`,
    );
    const ok = await evaluate(socket, `(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled);
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(ok, true, `enabled button "${label}" should exist`);
  };
  const setNumInput = async (selector, value) => {
    const ok = await evaluate(socket, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(String(value))});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.equal(ok, true, `input ${selector} should be editable`);
  };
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
        `http://127.0.0.1:${server.port}/app-browser.html?profile=ld2410b&device_id=chrome-ld2410b-a`,
      ],
    });
    const page = await waitPage(debugPort, 5000);
    socket = connectCdp(page.webSocketDebuggerUrl, { openTimeoutMs: 3000, commandTimeoutMs: 1000 });
    await socket.send('Runtime.enable');
    await waitForText(socket, { timeoutMs: 8000, commandTimeoutMs: 1000, match: '模拟页面。不是系统串口授权框' });
    await waitForText(socket, { timeoutMs: 8000, commandTimeoutMs: 1000, match: '选择雷达' });

    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-params-panel"]'))`, 3000, 'radar params panel');

    await clickBtn('读取当前参数');
    await waitCond(`document.querySelector('input[data-radar-gate="move.3"]')?.value === '50'`, 4000, 'initial read gate 3 = 50');

    // R6-01: consecutive saves 50 -> 37 -> 38 -> 0 without false conflict banner or manual re-read
    for (const nextVal of [37, 38, 0]) {
      await setNumInput('input[data-radar-gate="move.3"]', nextVal);
      await waitCond(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '写入并验证参数')?.disabled === false`, 2000, `save enabled for ${nextVal}`);
      await clickBtn('写入并验证参数');
      await waitCond(`document.querySelector('[data-radar-params-state]')?.textContent?.includes('已写入并回读一致') && window.__mwcp.device.radarParams.values.move_threshold[3] === ${nextVal}`, 4000, `saved ${nextVal}`);
      assert.equal(await evaluate(socket, `Boolean(document.querySelector('[data-testid="radar-conflict-banner"]'))`), false);
      assert.equal(await evaluate(socket, `document.querySelector('input[data-radar-gate="move.3"]')?.value`), String(nextVal));
    }

    // Re-enable test after 0 -> edit another value & handle non-conflicting external update
    await setNumInput('input[data-radar-gate="move.3"]', 22);
    await waitCond(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '写入并验证参数')?.disabled === false`, 2000, 'save enabled after 0');
    await evaluate(socket, `(() => {
      const dev = window.__mwcp.device;
      for (let i = 0; i < 10; i += 1) dev.poll();
      dev.radarParams.values.move_threshold[5] = 88;
      dev.offerEvent(0x8002, dev.status(dev.now()));
      return true;
    })()`);
    await waitCond(`document.querySelector('input[data-radar-gate="move.5"]')?.value === '88'`, 3000, 'non-conflicting external gate 5 = 88 absorbed');
    assert.equal(await evaluate(socket, `document.querySelector('input[data-radar-gate="move.3"]')?.value`), '22');
    assert.equal(await evaluate(socket, `Boolean(document.querySelector('[data-testid="radar-conflict-banner"]'))`), false);

    // Same-field external conflict blocks save until re-read
    await evaluate(socket, `(() => {
      const dev = window.__mwcp.device;
      for (let i = 0; i < 10; i += 1) dev.poll();
      dev.radarParams.values.move_threshold[3] = 66;
      dev.offerEvent(0x8002, dev.status(dev.now()));
      return true;
    })()`);
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-conflict-banner"]'))`, 3000, 'same-field conflict banner');
    assert.equal(await evaluate(socket, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '写入并验证参数')?.disabled`), true);
    await clickBtn('读取当前参数');
    await waitCond(`document.querySelector('input[data-radar-gate="move.3"]')?.value === '66' && !document.querySelector('[data-testid="radar-conflict-banner"]')`, 3000, 're-read clears conflict');

    // Delayed save transitions cleanly without spurious conflict
    await evaluate(socket, `(() => { window.__mwcp.device.autoCompleteRadarOps = false; return true; })()`);
    await setNumInput('input[data-radar-gate="move.3"]', 44);
    await clickBtn('写入并验证参数');
    await waitCond(`document.querySelector('[data-radar-params-state]')?.dataset?.radarParamsState === 'running'`, 2000, 'write in flight');
    await evaluate(socket, `(() => {
      const dev = window.__mwcp.device;
      const job = [...dev.activeJobs.values()][0];
      setTimeout(() => {
        dev.applyRadarAction('radar.params_set', job.meta || {}, dev.uptime + dev.now());
        dev.advanceJob(job.job_id, 'succeeded', { stage: 'done', result: { verified: true, verification: 'readback' } });
      }, 150);
      return true;
    })()`);
    await waitCond(`window.__mwcp.device.radarParams.values.move_threshold[3] === 44 && document.querySelector('[data-radar-params-state]')?.textContent?.includes('已写入并回读一致')`, 4000, 'delayed save finished');
    await evaluate(socket, `window.__mwcp.device.autoCompleteRadarOps = true`);
    assert.equal(await evaluate(socket, `document.querySelector('input[data-radar-gate="move.3"]')?.value`), '44');
    assert.equal(await evaluate(socket, `Boolean(document.querySelector('[data-testid="radar-conflict-banner"]'))`), false);
    await setNumInput('input[data-radar-field="max_moving_gate"]', 6);

    // R6-02 Counterexample A + D & R6-03 in real Chrome DOM
    await evaluate(socket, `(() => {
      const dev = window.__mwcp.device;
      window.__mwcp.actionStartSeen = false;
      const origDispatch = dev.dispatch.bind(dev);
      dev.dispatch = (frame, now) => {
        if (frame.code === 0x0041) { window.__mwcp.actionStartSeen = true; return null; }
        return origDispatch(frame, now);
      };
      return true;
    })()`);
    await clickBtn('写入并验证参数');
    await waitCond(`window.__mwcp.actionStartSeen === true`, 3000, 'action start sent without response');
    await clickBtn('断开');
    await waitCond(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '连接设备' && !b.disabled))`, 4000, 'disconnected after interrupted write');

    // Reconnect SAME Device A where max_moving_gate is STILL 8
    await evaluate(socket, `Boolean(window.__mwcp.swapDevice({ profile: 'ld2410b', deviceId: 'chrome-ld2410b-a' }))`);
    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-unknown-banner"]'))`, 3000, 'unknown banner visible on A');

    // Counterexample D: clicking Read Parameters and switching tabs preserves unknown banner & buttons
    await clickBtn('读取当前参数');
    await waitCond(`document.querySelector('input[data-radar-field="max_moving_gate"]')?.value === '8'`, 4000, 're-read works while write unknown');
    assert.equal(await evaluate(socket, `Boolean(document.querySelector('[data-testid="radar-unknown-banner"]'))`), true);
    await clickBtn('实时');
    await clickBtn('配置');
    await clickBtn('雷达参数');
    assert.equal(await evaluate(socket, `Boolean(document.querySelector('[data-testid="radar-unknown-banner"]'))`), true);

    // Check Result detects 8 !== 6 (READBACK_MISMATCH)
    await clickBtn('核对结果');
    await waitCond(`document.querySelector('[data-radar-params-state]')?.textContent?.includes('READBACK_MISMATCH')`, 4000, 'readback mismatch shown in DOM');

    // Cross-device isolation: make Device A unknown again, switch to Device B, B sees no unknown!
    await setNumInput('input[data-radar-field="max_moving_gate"]', 7);
    await evaluate(socket, `(() => {
      const dev = window.__mwcp.device;
      const origDispatch = dev.dispatch.bind(dev);
      window.__mwcp.actionStartSeen2 = false;
      dev.dispatch = (frame, now) => {
        if (frame.code === 0x0041) { window.__mwcp.actionStartSeen2 = true; return null; }
        return origDispatch(frame, now);
      };
      return true;
    })()`);
    await clickBtn('写入并验证参数');
    await waitCond(`window.__mwcp.actionStartSeen2 === true`, 3000, 'second interrupted write sent');
    await clickBtn('断开');
    await waitCond(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '连接设备' && !b.disabled))`, 4000, 'disconnected before B');

    await evaluate(socket, `Boolean(window.__mwcp.swapDevice({ profile: 'ld2410b', deviceId: 'chrome-ld2410b-b' }))`);
    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-params-panel"]'))`, 3000, 'panel on B');
    assert.equal(await evaluate(socket, `Boolean(document.querySelector('[data-testid="radar-unknown-banner"]'))`), false);
    await clickBtn('断开');
    await waitCond(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '连接设备' && !b.disabled))`, 4000, 'disconnected B');

    // Back to Device A -> unknown banner preserved -> Abandon Tracking -> warning & re-read clears it
    await evaluate(socket, `Boolean(window.__mwcp.swapDevice({ profile: 'ld2410b', deviceId: 'chrome-ld2410b-a' }))`);
    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-unknown-banner"]'))`, 3000, 'unknown banner restored on A');
    await clickBtn('放弃跟踪');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-abandoned-banner"]')) && document.querySelector('[data-testid="radar-abandoned-banner"]')?.textContent?.includes('不代表该写入未在设备上生效')`, 2000, 'abandon warning shown');
    await clickBtn('读取当前参数');
    await waitCond(`!document.querySelector('[data-testid="radar-abandoned-banner"]')`, 4000, 're-read clears abandon warning');

    // R7-02 real Chrome DOM check: indeterminate readback (read_ms: null) keeps unknown banner & blocks save until valid readback arrives
    await setNumInput('input[data-radar-field="max_moving_gate"]', 5);
    await evaluate(socket, `(() => {
      const dev = window.__mwcp.device;
      const origDispatch = dev.dispatch.bind(dev);
      window.__mwcp.actionStartSeen3 = false;
      dev.dispatch = (frame, now) => {
        if (frame.code === 0x0041) { window.__mwcp.actionStartSeen3 = true; return null; }
        return origDispatch(frame, now);
      };
      return true;
    })()`);
    await clickBtn('写入并验证参数');
    await waitCond(`window.__mwcp.actionStartSeen3 === true`, 3000, 'r702 interrupted write sent');
    await clickBtn('断开');
    await waitCond(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '连接设备' && !b.disabled))`, 4000, 'disconnected before indeterminate readback check');

    await evaluate(socket, `(() => {
      window.__mwcp.swapDevice({ profile: 'ld2410b', deviceId: 'chrome-ld2410b-a' });
      const dev = window.__mwcp.device;
      dev.radarParams.values.max_moving_gate = 5;
      window.__mwcp.allowValidReadMs = false;
      const origApply = dev.applyRadarAction.bind(dev);
      dev.applyRadarAction = (id, prm, now) => {
        const res = origApply(id, prm, now);
        if (id === 'radar.params_read') {
          dev.radarParams.read_ms = window.__mwcp.allowValidReadMs ? (dev.uptime + now + 500) : null;
        }
        return res;
      };
      return true;
    })()`);
    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-unknown-banner"]'))`, 3000, 'unknown banner before check');
    await clickBtn('核对结果');
    await waitCond(`document.querySelector('[data-testid="radar-unknown-banner"]')?.getAttribute('data-radar-unknown-reason') === 'missing_readback_time'`, 4000, 'indeterminate reason shown in DOM');
    assert.equal(await evaluate(socket, `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '写入并验证参数')?.disabled)`), true);

    await evaluate(socket, `window.__mwcp.allowValidReadMs = true`);
    await clickBtn('核对结果');
    await waitCond(`!document.querySelector('[data-testid="radar-unknown-banner"]') && document.querySelector('[data-radar-params-state]')?.textContent?.includes('当前设备参数与期望一致')`, 4000, 'valid follow-up readback recovers cleanly in DOM');

    // R7-R1 real Chrome DOM check: repeated stale read_ms=200 after trusted 300 keeps unknown banner & disabled save button across multiple clicks; valid 400 recovers
    await clickBtn('断开');
    await waitCond(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '连接设备' && !b.disabled))`, 4000, 'disconnected before R7-R1 setup');
    await evaluate(socket, `(() => {
      window.__mwcp.swapDevice({ profile: 'ld2410b', deviceId: 'chrome-ld2410b-r7r1' });
      const dev = window.__mwcp.device;
      dev.radarParams.values.max_moving_gate = 8;
      dev.radarParams.read_ms = 100;
      const origDispatch = dev.dispatch.bind(dev);
      window.__mwcp.actionStartSeen4 = false;
      dev.dispatch = (frame, now) => {
        if (frame.code === 0x0041) {
          const payload = frame.json || {};
          if (payload.action_id === 'radar.params_set') { window.__mwcp.actionStartSeen4 = true; return null; }
        }
        return origDispatch(frame, now);
      };
      return true;
    })()`);
    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-params-panel"]'))`, 3000, 'panel ready for R7-R1 write');
    await setNumInput('input[data-radar-field="max_moving_gate"]', 7);
    await clickBtn('写入并验证参数');
    await waitCond(`window.__mwcp.actionStartSeen4 === true`, 3000, 'r7r1 interrupted write sent');
    await clickBtn('断开');
    await waitCond(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '连接设备' && !b.disabled))`, 4000, 'disconnected before R7-R1 repeated stale check');

    await evaluate(socket, `(() => {
      window.__mwcp.swapDevice({ profile: 'ld2410b', deviceId: 'chrome-ld2410b-r7r1' });
      const dev = window.__mwcp.device;
      dev.radarParams.values.max_moving_gate = 8;
      dev.radarParams.read_ms = 300;
      window.__mwcp.r7r1Phase = 'attach';
      window.__mwcp.r7r1StatusGets = 0;
      const origDispatch = dev.dispatch.bind(dev);
      dev.dispatch = (frame, now) => {
        const res = origDispatch(frame, now);
        if (frame.code === 0x0012 && window.__mwcp.r7r1Phase !== 'attach') {
          setTimeout(() => { window.__mwcp.r7r1StatusGets += 1; }, 40);
        }
        return res;
      };
      const origStatus = dev.status.bind(dev);
      dev.status = (now) => {
        const body = structuredClone(origStatus(now));
        if (window.__mwcp.r7r1Phase === 'stale200') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = 200;
          body.radar_params.values.max_moving_gate = 7;
        } else if (window.__mwcp.r7r1Phase === 'valid400') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = 400;
          body.radar_params.values.max_moving_gate = 7;
        }
        return body;
      };
      return true;
    })()`);
    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await waitCond(`Boolean(document.querySelector('[data-testid="radar-unknown-banner"]'))`, 3000, 'unknown banner before R7-R1 check');

    await evaluate(socket, `window.__mwcp.r7r1Phase = 'stale200'`);
    await clickBtn('核对结果');
    await waitCond(`window.__mwcp.r7r1StatusGets >= 1 && document.querySelector('[data-testid="radar-unknown-banner"]')?.getAttribute('data-radar-unknown-reason') === 'stale_readback_time'`, 4000, '1st stale 200 rejected in DOM');
    assert.equal(await evaluate(socket, `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '写入并验证参数')?.disabled)`), true);

    await clickBtn('核对结果');
    await waitCond(`window.__mwcp.r7r1StatusGets >= 2 && document.querySelector('[data-testid="radar-unknown-banner"]')?.getAttribute('data-radar-unknown-reason') === 'stale_readback_time'`, 4000, '2nd repeated stale 200 still rejected in DOM');
    assert.equal(await evaluate(socket, `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '写入并验证参数')?.disabled)`), true);
    assert.equal(await evaluate(socket, `Boolean(document.querySelector('[data-radar-params-state]')?.textContent?.includes('已写入并回读一致') || document.querySelector('[data-radar-params-state]')?.textContent?.includes('当前设备参数与期望一致'))`), false);

    await evaluate(socket, `window.__mwcp.r7r1Phase = 'valid400'`);
    await clickBtn('核对结果');
    await waitCond(`!document.querySelector('[data-testid="radar-unknown-banner"]') && document.querySelector('[data-radar-params-state]')?.textContent?.includes('当前设备参数与期望一致')`, 4000, 'valid 400 readback clears protection in DOM');

    // R7-R2 real Chrome DOM check: manual read rejecting stale / failed / missing snapshots preserves unsaved draft 37, recovers 66 on valid read, and supports subsequent save 68
    await clickBtn('断开');
    await waitCond(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '连接设备' && !b.disabled))`, 4000, 'disconnected before R7-R2 check');
    await evaluate(socket, `(() => {
      window.__mwcp.swapDevice({ profile: 'ld2410b', deviceId: 'chrome-ld2410b-r7r2' });
      const dev = window.__mwcp.device;
      dev.radarParams.values.move_threshold[3] = 50;
      window.__mwcp.r7r2Mode = 'normal';
      window.__mwcp.r7r2StatusGets = 0;
      const origDispatch = dev.dispatch.bind(dev);
      dev.dispatch = (frame, now) => {
        const res = origDispatch(frame, now);
        if (frame.code === 0x0012 && window.__mwcp.r7r2CountReads) {
          setTimeout(() => { window.__mwcp.r7r2StatusGets += 1; }, 40);
        }
        return res;
      };
      const origStatus = dev.status.bind(dev);
      dev.status = (now) => {
        const body = structuredClone(origStatus(now));
        if (window.__mwcp.r7r2Mode === 'stale') {
          body.radar_params.state = 'ready';
          body.radar_params.read_ms = 200;
          body.radar_params.values.move_threshold[3] = 43;
        } else if (window.__mwcp.r7r2Mode === 'failed') {
          body.radar_params.state = 'failed';
          body.radar_params.values = null;
        } else if (window.__mwcp.r7r2Mode === 'missing') {
          delete body.radar_params;
        }
        return body;
      };
      return true;
    })()`);
    await clickBtn('连接设备', 6000);
    await waitConsoleLiveReady(socket, 8000);
    await clickBtn('配置');
    await clickBtn('雷达参数');
    await clickBtn('读取当前参数');
    await waitCond(`document.querySelector('[data-radar-params-state]')?.textContent === '已读取' && !document.querySelector('input[data-radar-gate="move.3"]')?.disabled && document.querySelector('input[data-radar-gate="move.3"]')?.value === '50'`, 4000, 'initial R7-R2 read 50');

    await setNumInput('input[data-radar-gate="move.3"]', 37);
    await evaluate(socket, `(() => {
      window.__mwcp.device.radarParams.values.move_threshold[3] = 66;
      window.__mwcp.r7r2CountReads = true;
      window.__mwcp.r7r2Mode = 'stale';
      return true;
    })()`);
    await clickBtn('读取当前参数');
    await waitCond(`window.__mwcp.r7r2StatusGets >= 1 && document.querySelector('[data-testid="radar-read-error"]')?.getAttribute('data-radar-read-reason') === 'stale_readback_time' && !document.querySelector('input[data-radar-gate="move.3"]')?.disabled`, 4000, 'stale read error shown');
    assert.equal(await evaluate(socket, `document.querySelector('input[data-radar-gate="move.3"]')?.value`), '37');
    assert.match(await evaluate(socket, `document.querySelector('[data-radar-params-state]')?.textContent || ''`), /失败/);

    await evaluate(socket, `window.__mwcp.r7r2Mode = 'failed'`);
    await clickBtn('读取当前参数');
    await waitCond(`window.__mwcp.r7r2StatusGets >= 2 && document.querySelector('[data-testid="radar-read-error"]')?.getAttribute('data-radar-read-reason') === 'invalid_readback_status' && !document.querySelector('input[data-radar-gate="move.3"]')?.disabled`, 4000, 'failed read error shown');
    assert.equal(await evaluate(socket, `document.querySelector('input[data-radar-gate="move.3"]')?.value`), '37');
    assert.match(await evaluate(socket, `document.querySelector('[data-radar-params-state]')?.textContent || ''`), /失败/);

    await evaluate(socket, `window.__mwcp.r7r2Mode = 'missing'`);
    await clickBtn('读取当前参数');
    await waitCond(`window.__mwcp.r7r2StatusGets >= 3 && document.querySelector('[data-testid="radar-read-error"]')?.getAttribute('data-radar-read-reason') === 'missing_readback_params' && !document.querySelector('input[data-radar-gate="move.3"]')?.disabled`, 4000, 'missing radar_params error shown');
    assert.equal(await evaluate(socket, `document.querySelector('input[data-radar-gate="move.3"]')?.value`), '37');
    assert.match(await evaluate(socket, `document.querySelector('[data-radar-params-state]')?.textContent || ''`), /失败/);

    // Recover with valid read of 66, then save 68 cleanly
    await evaluate(socket, `window.__mwcp.r7r2Mode = 'normal'`);
    await clickBtn('读取当前参数');
    await waitCond(`window.__mwcp.r7r2StatusGets >= 4 && !document.querySelector('[data-testid="radar-read-error"]') && !document.querySelector('input[data-radar-gate="move.3"]')?.disabled && document.querySelector('input[data-radar-gate="move.3"]')?.value === '66'`, 4000, 'valid read loads 66 cleanly');
    assert.equal(await evaluate(socket, `document.querySelector('[data-radar-params-state]')?.textContent`), '已读取');

    await setNumInput('input[data-radar-gate="move.3"]', 68);
    await clickBtn('写入并验证参数');
    await waitCond(`window.__mwcp.device.radarParams.values.move_threshold[3] === 68 && document.querySelector('[data-radar-params-state]')?.textContent?.includes('已写入并回读一致')`, 4000, 'follow-up save 68 succeeded');
    assert.equal(await evaluate(socket, `document.querySelector('input[data-radar-gate="move.3"]')?.value`), '68');
  } finally {
    socket?.close();
    if (browser) await browser.close();
    await server.close();
  }
});
