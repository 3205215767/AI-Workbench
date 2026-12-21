'use strict';
/**
 * 冒烟测试：真实加载主进程与页面，检查有没有运行时错误。
 * 用法：npx electron smoke.js
 */

require('./main.js');

const { app, BrowserWindow } = require('electron');

const errors = [];

async function waitForWindow() {
  for (let i = 0; i < 80; i++) {
    const w = BrowserWindow.getAllWindows()[0];
    if (w) return w;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

app.whenReady().then(async () => {
  const win = await waitForWindow();
  if (!win) {
    console.log('SMOKE_FAIL 窗口没创建');
    app.exit(1);
    return;
  }

  win.webContents.on('did-fail-load', (_e, code, desc) => {
    errors.push('LOAD_FAIL ' + code + ' ' + desc);
  });

  win.webContents.on('console-message', (...args) => {
    let level = 0;
    let message = '';
    const second = args[1];
    if (second && typeof second === 'object') {
      level = second.level;
      message = second.message;
    } else {
      level = second;
      message = args[2];
    }
    const isErr = level === 2 || level === 3 || level === 'error';
    if (isErr) errors.push('CONSOLE: ' + message);
  });

  // 等页面稳定（init 里有异步探测）
  await new Promise((r) => setTimeout(r, 3500));

  let probe;
  try {
    probe = await win.webContents.executeJavaScript(`(() => ({
      views: document.querySelectorAll('.view').length,
      nav: document.querySelectorAll('.nav-item').length,
      svc: document.querySelectorAll('.svc').length,
      providerCount: document.querySelectorAll('#chatProvider option').length,
      viewTitle: (document.getElementById('viewTitle') || {}).textContent,
      hasWb: typeof window.wb,
      hasWbConfigLoad: typeof (window.wb && window.wb.configLoad),
      modelRows: document.querySelectorAll('#modelBody tr').length,
      brandVer: (document.getElementById('brandVersion') || {}).textContent,
      aboutItems: document.querySelectorAll('#aboutList dt').length
    }))()`);
  } catch (e) {
    probe = { error: e.message };
  }

  console.log('SMOKE_PROBE ' + JSON.stringify(probe));
  console.log('SMOKE_ERRORS ' + JSON.stringify(errors, null, 0));

  const ok = probe && !probe.error && probe.views >= 6 && probe.hasWb === 'object' && probe.aboutItems >= 5;
  console.log(ok ? 'SMOKE_OK' : 'SMOKE_FAIL');

  setTimeout(() => app.exit(ok ? 0 : 1), 200);
});
