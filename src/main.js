'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, desktopCapturer, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const https = require('https');
const os = require('os');
const net = require('net');
const { spawn, exec } = require('child_process');

let mainWin = null;

/** 应用版本取 package.json，开发模式下 app.getVersion() 会返回 Electron 的版本 */
let APP_VERSION = '0.1.0';
try {
  APP_VERSION = require('./package.json').version || APP_VERSION;
} catch { /* 打包后可能读不到，用默认值 */ }

/* ------------------------------------------------------------------ */
/* 路径：程序和数据跟着可执行文件走                                      */
/* ------------------------------------------------------------------ */

/** 程序目录：安装版是安装位置，开发时是源码目录 */
const APP_DIR = app.isPackaged ? path.dirname(process.execPath) : __dirname;

/**
 * 配置文件放在用户配置目录（%APPDATA%\AI-Workbench），不跟程序走。
 * 程序装在 Program Files 或 LocalAppData 时那里不一定可写，
 * 而且卸载重装不该把用户的设置一起清掉。
 */
// 固定下来，避免 package.json 里 name / productName 变动导致设置"搬家"
try {
  app.setPath('userData', path.join(app.getPath('appData'), 'AI-Workbench'));
} catch { /* 改不了就用默认 */ }

const CONFIG_DIR = app.getPath('userData');

/**
 * 数据根目录（模型 / 对话 / 导出 / 日志）：
 * - 开发：源码下的 devdata
 * - 安装版：用户主目录下的 .ai-workbench（模型可能几十 GB，不塞系统目录）
 * - 便携版：exe 旁边已经有 Models / Data 就继续用原地，不搬家
 */
function pickDefaultRoot() {
  if (!app.isPackaged) return path.join(__dirname, 'devdata');

  for (const name of ['Models', 'Data']) {
    try {
      if (fs.existsSync(path.join(APP_DIR, name))) return APP_DIR;
    } catch { /* 读不到就当没有 */ }
  }

  return path.join(os.homedir(), '.ai-workbench');
}

let WORK_ROOT = pickDefaultRoot();
let MODELS_DIR = path.join(WORK_ROOT, 'Models');
let DATA_DIR = path.join(WORK_ROOT, 'Data');

/** 读配置：优先用户配置目录；便携版遗留的 config.json 自动搬过来 */
function readConfigSync() {
  const primary = path.join(CONFIG_DIR, 'config.json');

  try {
    return JSON.parse(fs.readFileSync(primary, 'utf8'));
  } catch { /* 继续找旧位置 */ }

  const legacy = path.join(APP_DIR, 'config.json');
  try {
    const text = fs.readFileSync(legacy, 'utf8');
    const cfg = JSON.parse(text);
    try {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(primary, text, 'utf8');
    } catch { /* 搬不过去也能用，下次还会读旧的 */ }
    return cfg;
  } catch {
    return null;
  }
}

/**
 * 各类数据的存放位置，每一项都可以在设置里单独改。
 * 未配置时按工作根目录推导。
 */
const PATH_KEYS = ['models', 'conversations', 'knowledge', 'downloads', 'scratch', 'exports'];

let PATHS = {};

function defaultPaths(root) {
  const base = root || WORK_ROOT;
  return {
    models: path.join(base, 'Models'),
    conversations: path.join(base, 'Data', 'conversations'),
    knowledge: path.join(base, 'Data', 'knowledge'),
    downloads: path.join(base, 'Data', 'downloads'),
    scratch: path.join(base, 'Data', 'tmp'),
    exports: path.join(base, 'Data', 'exports')
  };
}

function applyPathConfig(cfg, root) {
  const defaults = defaultPaths(root);
  PATHS = {};
  for (const k of PATH_KEYS) {
    const v = cfg && typeof cfg[k] === 'string' && cfg[k].trim() ? cfg[k].trim() : defaults[k];
    PATHS[k] = v;
  }
  MODELS_DIR = PATHS.models;
  DATA_DIR = path.join(root || WORK_ROOT, 'Data');
  ensureDirs();
}

/* ------------------------------------------------------------------ */
/* 权限与审计                                                          */
/* ------------------------------------------------------------------ */

/**
 * 权限模型
 *   safe —— 默认。只能操作应用自己的目录（模型库、导出、知识库）。
 *   full —— 完全访问。可执行任意命令、读写任意路径。
 *
 * 注意：full 目前没有界面入口，只能通过配置文件里的
 *       "privilege": "full" 打开，重启生效。
 *       这是刻意留白，等使用者决定开启方式。
 */
const PRIV = { mode: 'safe' };

function loadPrivilege(cfg) {
  const m = cfg && typeof cfg.privilege === 'string' ? cfg.privilege.trim() : '';
  PRIV.mode = m === 'full' ? 'full' : 'safe';
}

function hasFullAccess() {
  return PRIV.mode === 'full';
}

/** 审计日志：Data/logs/YYYY-MM-DD.log，一行一条，不打断任何操作 */
async function audit(action, detail) {
  try {
    const dir = path.join(DATA_DIR, 'logs');
    await fsp.mkdir(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const line = `${new Date().toISOString()}\t${action}\t${String(detail).replace(/[\r\n]+/g, ' ').slice(0, 800)}\n`;
    await fsp.appendFile(path.join(dir, day + '.log'), line, 'utf8');
  } catch { /* 日志写不进去也不能影响主流程 */ }
}

/** 是否以管理员身份运行：net session 只有提权之后才执行成功 */
function detectElevated() {
  return new Promise((resolve) => {
    exec('net session', { windowsHide: true, timeout: 4000 }, (err) => resolve(!err));
  });
}

/** 模型分类子目录，下载时按类型落位 */
const MODEL_SUBDIRS = {
  text: 'text',
  image: 'image',
  video: 'video',
  audio: 'audio',
  component: 'components',
  other: 'misc'
};

function ensureDirs() {
  const dirs = [WORK_ROOT, MODELS_DIR, DATA_DIR, PATHS.conversations, PATHS.knowledge, PATHS.downloads, PATHS.scratch, PATHS.exports];
  for (const key of Object.keys(MODEL_SUBDIRS)) {
    dirs.push(path.join(MODELS_DIR, MODEL_SUBDIRS[key]));
  }
  for (const d of dirs) {
    if (!d) continue;
    try {
      fs.mkdirSync(d, { recursive: true });
    } catch (e) {
      console.error('建目录失败', d, e.message);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

function createWindow() {
  mainWin = new BrowserWindow({
    width: 1340,
    height: 880,
    minWidth: 1040,
    minHeight: 660,
    backgroundColor: '#0e1014',
    title: 'AI 工作台',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  });

  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWin.once('ready-to-show', () => mainWin.show());

  // 外部链接交给系统浏览器，不在应用内打开
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.argv.includes('--dev')) {
    mainWin.webContents.openDevTools({ mode: 'detach' });
  }
}

/* ------------------------------------------------------------------ */
/* 单实例：重复双击不再开第二个窗口，只把已有的拉到前台                  */
/* ------------------------------------------------------------------ */

const gotSingleLock = app.requestSingleInstanceLock();

if (!gotSingleLock) {
  // 已有实例在跑，本进程直接退场
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWin || mainWin.isDestroyed()) return;

    if (mainWin.isMinimized()) mainWin.restore();
    if (!mainWin.isVisible()) mainWin.show();

    mainWin.focus();
    mainWin.flashFrame(true);
    setTimeout(() => {
      try {
        if (mainWin && !mainWin.isDestroyed()) mainWin.flashFrame(false);
      } catch { /* 窗口可能已关闭 */ }
    }, 1200);
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.aiworkbench.workbench');
    }

    // 先按默认建目录，再读配置覆盖成用户自定义位置
    const cfg = readConfigSync();

    if (cfg && typeof cfg.root === 'string' && cfg.root.trim()) {
      WORK_ROOT = cfg.root.trim();
      MODELS_DIR = path.join(WORK_ROOT, 'Models');
      DATA_DIR = path.join(WORK_ROOT, 'Data');
    }

    applyPathConfig(cfg && cfg.paths, WORK_ROOT);

    if (cfg) {
      if (cfg.hfToken) HF_TOKEN = String(cfg.hfToken);
      if (cfg.hfBase) HF_BASE = String(cfg.hfBase);
      loadPrivilege(cfg);
    }

    createWindow();

    detectElevated().then((v) => audit('start', 'v' + APP_VERSION + ' elevated=' + v));

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    // 退出前杀掉本地推理进程，释放显存（llama-server 是独立进程，不随父进程退出）
    if (typeof llamaProc !== 'undefined' && llamaProc) {
      try { llamaProc.kill(); } catch { /* ignore */ }
      if (process.platform === 'win32' && llamaProc.pid) {
        try {
          spawn('taskkill', ['/PID', String(llamaProc.pid), '/T', '/F'], { windowsHide: true });
        } catch { /* ignore */ }
      }
      llamaProc = null;
    }
  });
}

/* ------------------------------------------------------------------ */
/* HTTP 基础能力                                                        */
/* ------------------------------------------------------------------ */

/**
 * 统一的请求封装，支持流式回调。
 * @param {object} opts {url, method, headers, body, timeout}
 * @param {Function} onChunk 收到数据块时回调
 */
function request(opts, onChunk) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(opts.url);
    } catch (e) {
      return reject(new Error('地址无效：' + opts.url));
    }

    const lib = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({}, opts.headers || {});
    let payload = opts.body;

    if (payload !== undefined && payload !== null && !Buffer.isBuffer(payload) && typeof payload !== 'string') {
      payload = JSON.stringify(payload);
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
      }
    }
    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers,
        timeout: opts.timeout || 0
      },
      (res) => {
        const status = res.statusCode || 0;

        if (status >= 400) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => { body += d; });
          res.on('end', () => {
            reject(new Error(`HTTP ${status} ${res.statusMessage || ''} - ${body.slice(0, 800)}`));
          });
          return;
        }

        if (onChunk) {
          res.setEncoding('utf8');
          res.on('data', (chunk) => onChunk(chunk));
        } else {
          const parts = [];
          res.on('data', (chunk) => parts.push(chunk));
          res.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
          res.on('error', reject);
          return;
        }

        res.on('end', () => resolve(''));
        res.on('error', reject);
      }
    );

    req.on('error', (err) => reject(new Error(err.code === 'ECONNREFUSED' ? '连接被拒绝，服务可能没启动' : err.message)));
    req.on('timeout', () => req.destroy(new Error('连接超时')));

    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy(new Error('已中止'));
      } else {
        opts.signal.addEventListener('abort', () => req.destroy(new Error('已中止')));
      }
    }

    if (payload !== undefined && payload !== null) req.write(payload);
    req.end();
  });
}

/** 带重定向跟随的 GET，用于取 README 这类会 302 到缓存地址的资源 */
function requestFollow(opts) {
  return new Promise((resolve, reject) => {
    let redirects = 0;

    const go = (url) => {
      let u;
      try {
        u = new URL(url);
      } catch {
        return reject(new Error('地址无效'));
      }

      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.get(url, { headers: opts.headers || UA, timeout: opts.timeout || 20000 }, (res) => {
        const code = res.statusCode || 0;

        if (code >= 300 && code < 400 && res.headers.location && redirects < 6) {
          redirects++;
          res.resume();
          return go(new URL(res.headers.location, url).toString());
        }

        if (code >= 400) {
          res.resume();
          return reject(new Error('HTTP ' + code));
        }

        const parts = [];
        res.on('data', (d) => parts.push(d));
        res.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
        res.on('error', reject);
      });

      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('连接超时')));
    };

    go(opts.url);
  });
}

/** 探测单个端口 */
function probePort(port, timeoutMs = 900) {  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/', timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve({ alive: true, status: res.statusCode });
      }
    );
    req.on('error', () => resolve({ alive: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ alive: false });
    });
  });
}

/* ------------------------------------------------------------------ */
/* IPC: 服务探测                                                        */
/* ------------------------------------------------------------------ */

const SERVICE_TARGETS = [
  { key: 'ollama',   port: 11434, name: 'Ollama',     kind: 'chat',  hint: 'ollama serve' },
  { key: 'lmstudio', port: 1234,  name: 'LM Studio',  kind: 'chat',  hint: 'LM Studio → Developer → Start Server' },
  { key: 'comfyui',  port: 8188,  name: 'ComfyUI',    kind: 'media', hint: 'python main.py' },
  { key: 'funasr',   port: 10095, name: 'FunASR',     kind: 'audio', hint: 'python -m funasr.server' }
];

ipcMain.handle('probe-services', async () => {
  const results = await Promise.all(SERVICE_TARGETS.map((t) => probePort(t.port)));
  return SERVICE_TARGETS.map((t, i) => ({ ...t, ...results[i] }));
});

/* ------------------------------------------------------------------ */
/* IPC: 通用 HTTP 代理（云端 API / 本地服务都走这里）                    */
/* ------------------------------------------------------------------ */

ipcMain.handle('http-json', async (_e, opts) => {
  try {
    const text = await request(opts);
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return { ok: true, data: text };
    }
  } catch (err) {
    // 把网络失败当作数据返回，避免 Electron 在控制台打印整段堆栈
    return { ok: false, error: err.message };
  }
});

/* 流式对话：主进程持有连接，逐块推给渲染进程。支持中止 */
const activeChatReqs = new Map();  // reqId -> AbortController

ipcMain.on('chat-stream', (event, reqId, opts) => {
  const ac = new AbortController();
  activeChatReqs.set(reqId, ac);
  opts.signal = ac.signal;

  request(opts, (chunk) => {
    if (!event.sender.isDestroyed()) event.sender.send('chat-stream-chunk', reqId, chunk);
  })
    .then(() => {
      activeChatReqs.delete(reqId);
      if (!event.sender.isDestroyed()) event.sender.send('chat-stream-done', reqId);
    })
    .catch((err) => {
      activeChatReqs.delete(reqId);
      if (!event.sender.isDestroyed()) event.sender.send('chat-stream-error', reqId, err.message);
    });
});

ipcMain.on('chat-abort', (_e, reqId) => {
  const ac = activeChatReqs.get(reqId);
  if (ac) {
    ac.abort();
    activeChatReqs.delete(reqId);
  }
});

/* ------------------------------------------------------------------ */
/* IPC: 模型文件扫描                                                     */
/* ------------------------------------------------------------------ */

const MODEL_EXTS = new Set(['.gguf', '.safetensors', '.onnx', '.pt', '.pth', '.bin', '.mlx', '.ckpt', '.sft']);

/** 从文件名粗略判断（GGUF 量化标记） */
function parseQuant(name) {
  const m = name.match(/(Q\d+_K(?:_[SML])?|Q\d+_\d|IQ\d+_\w+|F16|FP16|BF16|FP8|Q8_0|Q6_K|Q5_K_M|Q4_K_M|Q4_0|Q3_K_M|Q2_K)/i);
  return m ? m[1].toUpperCase() : '';
}

/** 从路径猜模型家族/角色 */
function guessKind(name) {
  const n = name.toLowerCase();
  if (/wan|t2v|i2v|svd|animate|ltx|hunyuan|cogvideo/.test(n)) return 'video';
  if (/whisper|sensevoice|paraformer|funasr|asr/.test(n)) return 'audio';
  if (/vae|clip|t5|umt5|text_encoder|text-encoder|lora|controlnet|mmproj/.test(n)) return 'component';
  if (/sd15|sd1\.5|sdxl|sd3|flux|dall|kolors|stable-diffusion|diffusion/.test(n)) return 'image';
  return 'text';
}

const KIND_LABEL = {
  text: '文本模型',
  image: '图像模型',
  video: '视频模型',
  audio: '音频模型',
  component: '组件/编码器',
  other: '其他'
};

async function walk(dir, depth, out, limit) {
  if (depth > 5 || out.length >= limit) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= limit) return;
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await walk(full, depth + 1, out, limit);
    } else if (MODEL_EXTS.has(path.extname(ent.name).toLowerCase())) {
      try {
        const st = await fsp.stat(full);
        out.push({
          name: ent.name,
          path: full,
          size: st.size,
          sizeText: formatSize(st.size),
          quant: parseQuant(ent.name),
          kind: guessKind(ent.name),
          ext: path.extname(ent.name).replace('.', '').toUpperCase()
        });
      } catch {
        /* 读不到就跳过 */
      }
    }
  }
}

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}

ipcMain.handle('scan-models', async (_e, dirs) => {
  const found = [];
  const scanned = [];
  for (const d of dirs || []) {
    if (!d) continue;
    try {
      await fsp.access(d);
    } catch {
      scanned.push({ dir: d, ok: false, reason: '路径不存在' });
      continue;
    }
    const before = found.length;
    await walk(d, 0, found, 3000);
    scanned.push({ dir: d, ok: true, count: found.length - before });
  }
  found.sort((a, b) => b.size - a.size);
  return { models: found, scanned };
});

/** 推荐默认扫描目录 */
ipcMain.handle('default-model-dirs', async () => {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.ollama', 'models'),
    path.join(home, '.lmstudio', 'models'),
    path.join(home, '.cache', 'huggingface', 'hub')
  ];
  const ok = [];
  for (const c of candidates) {
    try {
      await fsp.access(c);
      ok.push(c);
    } catch { /* 不存在就算了 */ }
  }
  return ok;
});

/* ------------------------------------------------------------------ */
/* IPC: ComfyUI                                                         */
/* ------------------------------------------------------------------ */

/** 提交工作流，返回 prompt_id */
ipcMain.handle('comfy-submit', async (_e, { base, workflow, clientId }) => {
  const text = await request({
    url: `${trimSlash(base)}/prompt`,
    method: 'POST',
    body: { prompt: workflow, client_id: clientId }
  });
  const data = JSON.parse(text);
  if (data.error) throw new Error(typeof data.error === 'string' ? data.error : JSON.stringify(data.error));
  if (data.node_errors && Object.keys(data.node_errors).length) {
    throw new Error('工作流节点报错：' + JSON.stringify(data.node_errors).slice(0, 600));
  }
  return data.prompt_id;
});

/** 查询任务结果 */
ipcMain.handle('comfy-history', async (_e, { base, promptId }) => {
  const text = await request({ url: `${trimSlash(base)}/history/${promptId}` });
  const data = JSON.parse(text || '{}');
  const entry = data[promptId];
  if (!entry) return { done: false };

  const status = entry.status || {};
  if (status.status_str === 'error') {
    return { done: true, error: JSON.stringify(status.messages || {}).slice(0, 600) };
  }
  if (!status.completed) return { done: false };

  // 收集输出产物
  const outputs = entry.outputs || {};
  const items = [];
  for (const nodeId of Object.keys(outputs)) {
    const node = outputs[nodeId] || {};
    for (const key of ['images', 'gifs', 'videos']) {
      for (const it of node[key] || []) {
        items.push({
          type: key === 'images' ? 'image' : 'video',
          filename: it.filename,
          subfolder: it.subfolder || '',
          folderType: it.type || 'output',
          url: `${trimSlash(base)}/view?filename=${encodeURIComponent(it.filename)}&subfolder=${encodeURIComponent(it.subfolder || '')}&type=${encodeURIComponent(it.type || 'output')}`
        });
      }
    }
  }
  return { done: true, items };
});

/** 读取 ComfyUI 上可用的模型清单（checkpoints / unet / vae 等） */
ipcMain.handle('comfy-models', async (_e, { base }) => {
  try {
    const text = await request({ url: `${trimSlash(base)}/object_info` });
    const info = JSON.parse(text);
    const pick = (nodeName, field) => {
      const node = info[nodeName];
      if (!node) return [];
      const input = node.input && node.input.required && node.input.required[field];
      return (input && Array.isArray(input[0])) ? input[0] : [];
    };
    return {
      ok: true,
      checkpoints: pick('CheckpointLoaderSimple', 'ckpt_name'),
      unets: pick('UNETLoader', 'unet_name'),
      vaes: pick('VAELoader', 'vae_name'),
      clips: pick('CLIPLoader', 'clip_name'),
      loras: pick('LoraLoader', 'lora_name')
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/* ------------------------------------------------------------------ */
/* IPC: 对话框与系统                                                     */
/* ------------------------------------------------------------------ */

ipcMain.handle('pick-directory', async () => {
  const r = await dialog.showOpenDialog(mainWin, {
    properties: ['openDirectory', 'multiSelections'],
    title: '选择模型目录'
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('pick-files', async (_e, filters) => {
  const r = await dialog.showOpenDialog(mainWin, {
    properties: ['openFile', 'multiSelections'],
    title: '选择文件',
    filters: filters || undefined
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('open-external', async (_e, url) => {
  if (!/^https?:/i.test(String(url || ''))) return false;
  await shell.openExternal(String(url));
  return true;
});

ipcMain.handle('open-path', async (_e, target) => {
  if (!target) return false;
  const err = await shell.openPath(target);
  return err === '';
});

ipcMain.handle('show-in-folder', async (_e, target) => {
  if (target) shell.showItemInFolder(target);
  return true;
});

ipcMain.handle('app-info', async () => ({
  version: APP_VERSION,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  home: os.homedir()
}));

/** 检查更新：请求更新源的 latest.json，比对本机版本 */
ipcMain.handle('check-update', async (_e, baseUrl) => {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: '未配置更新源' };

  try {
    const text = await request({ url: base + '/latest.json', method: 'GET', timeout: 15000 });
    const j = JSON.parse(text);
    const latest = String(j.version || '').trim();
    if (!latest) return { ok: false, error: '更新源返回的 JSON 里没有 version 字段' };

    return {
      ok: true,
      current: APP_VERSION,
      latest,
      url: j.url || '',
      notes: j.notes || '',
      newer: isNewerVersion(latest, APP_VERSION)
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 简单版本号比较：按点拆分逐段比，忽略前缀 v */
function isNewerVersion(latest, current) {
  const norm = (s) => String(s || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const a = norm(latest);
  const b = norm(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* IPC: 文本保存                                                        */
/* ------------------------------------------------------------------ */

ipcMain.handle('save-text', async (_e, { content, suggested }) => {
  const r = await dialog.showSaveDialog(mainWin, {
    title: '保存文本',
    defaultPath: suggested || 'output.txt',
    filters: [{ name: '文本文件', extensions: ['txt'] }]
  });
  if (r.canceled || !r.filePath) return null;
  await fsp.writeFile(r.filePath, content, 'utf8');
  return r.filePath;
});

/* ------------------------------------------------------------------ */
/* IPC: 对话附件与结果保存                                              */
/* ------------------------------------------------------------------ */

/** 二进制下载（带重定向），给结果文件用 */
function requestBinary(url) {
  return new Promise((resolve, reject) => {
    let lib;
    let u;
    try {
      u = new URL(url);
      lib = u.protocol === 'https:' ? https : http;
    } catch {
      return reject(new Error('地址无效'));
    }

    const req = lib.get(url, (res) => {
      const code = res.statusCode || 0;

      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        return requestBinary(new URL(res.headers.location, url).toString()).then(resolve, reject);
      }
      if (code >= 400) {
        res.resume();
        return reject(new Error('HTTP ' + code));
      }

      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve(Buffer.concat(parts)));
      res.on('error', reject);
    });

    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('连接超时')));
  });
}

const ATTACH_TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.json', '.log',
  '.py', '.js', '.ts', '.tsx', '.jsx', '.c', '.h', '.cpp', '.hpp',
  '.java', '.cs', '.go', '.rs', '.html', '.css', '.xml',
  '.yml', '.yaml', '.ini', '.toml', '.sql', '.sh', '.bat', '.ps1'
]);
const ATTACH_IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

/** 读一个文件当附件：文本返回内容，图片返回 base64 */
ipcMain.handle('read-attachment', async (_e, filePath) => {
  let st;
  try {
    st = await fsp.stat(filePath);
  } catch {
    throw new Error('文件读不到：' + filePath);
  }

  if (st.size > 20 * 1024 * 1024) throw new Error('文件太大（上限 20MB）');

  const ext = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath);

  if (ATTACH_IMG_EXTS.has(ext)) {
    const buf = await fsp.readFile(filePath);
    const mime = ext === '.png' ? 'png'
      : ext === '.webp' ? 'webp'
      : ext === '.gif' ? 'gif'
      : ext === '.bmp' ? 'bmp'
      : 'jpeg';
    const b64 = buf.toString('base64');
    return {
      kind: 'image',
      name,
      size: st.size,
      base64: b64,
      dataUrl: `data:image/${mime};base64,${b64}`
    };
  }

  if (ATTACH_TEXT_EXTS.has(ext)) {
    let text = await fsp.readFile(filePath, 'utf8');
    const limit = 20000;
    const truncated = text.length > limit;
    if (truncated) text = text.slice(0, limit);
    return { kind: 'text', name, size: st.size, text, truncated };
  }

  // PDF / Word 解析成文本（复用知识库的解析函数）
  if (ext === '.pdf' || ext === '.docx') {
    try {
      let text = ext === '.pdf' ? await extractPdfText(filePath) : await extractDocxText(filePath);
      const limit = 20000;
      const truncated = text.length > limit;
      if (truncated) text = text.slice(0, limit);
      return { kind: 'text', name, size: st.size, text, truncated };
    } catch (e) {
      return { kind: 'unsupported', name, size: st.size, error: '解析失败：' + e.message };
    }
  }

  return {
    kind: 'unsupported',
    name,
    size: st.size,
    error: '这个格式读不了。目前支持文本、代码、图片、PDF、Word；视频和音频请去「音视频转写」'
  };
});

/** 把生成的结果存进导出目录，重名自动加序号 */
ipcMain.handle('save-to-exports', async (_e, { url, name }) => {
  const dir = PATHS.exports;
  await fsp.mkdir(dir, { recursive: true });

  const safe = String(name || 'output').replace(/[\\/:*?"<>|]/g, '_');
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, safe.length - ext.length) : safe;

  let target = path.join(dir, safe);
  let n = 1;
  while (fs.existsSync(target)) {
    target = path.join(dir, `${stem}_${n}${ext}`);
    n++;
  }

  const buf = await requestBinary(url);
  await fsp.writeFile(target, buf);
  return target;
});

/** 打开导出目录 */
ipcMain.handle('open-exports', async () => {
  await fsp.mkdir(PATHS.exports, { recursive: true });
  const err = await shell.openPath(PATHS.exports);
  return err === '';
});

/* ------------------------------------------------------------------ */
/* IPC: 音频转写                                                        */
/* ------------------------------------------------------------------ */
/** 手工拼 multipart，避免额外依赖 */
function buildMultipart(fields, filePath) {
  const boundary = '----WB' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const parts = [];
  for (const key of Object.keys(fields)) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${fields[key]}\r\n`,
      'utf8'
    ));
  }
  const buf = fs.readFileSync(filePath);
  const fname = path.basename(filePath);
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fname}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`,
    'utf8'
  ));
  parts.push(buf);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { boundary, body: Buffer.concat(parts) };
}

/** 走 OpenAI 兼容的 /audio/transcriptions */
ipcMain.handle('transcribe-file', async (_e, { url, key, model, file }) => {
  try {
    await fsp.access(file);
  } catch {
    throw new Error('文件不存在：' + file);
  }
  const { boundary, body } = buildMultipart({ model: model || 'whisper-1' }, file);
  const headers = { 'Content-Type': `multipart/form-data; boundary=${boundary}` };
  if (key) headers['Authorization'] = 'Bearer ' + key;

  const text = await request({ url, method: 'POST', headers, body, timeout: 0 });
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
});

/** 调用本机 Python + FunASR 做转写（离线路线） */
ipcMain.handle('transcribe-local', async (_e, { file, lang }) => {
  await fsp.access(file).catch(() => { throw new Error('文件不存在：' + file); });

  const script = path.join(__dirname, 'tools', 'transcribe.py');
  await fsp.access(script).catch(() => { throw new Error('缺少转写脚本 tools/transcribe.py'); });

  const args = [script, '--file', file];
  if (lang && lang !== 'auto') args.push('--lang', lang);

  const py = process.platform === 'win32' ? 'python' : 'python3';

  return new Promise((resolve, reject) => {
    const child = spawn(py, args, { windowsHide: true });
    let out = '';
    let err = '';

    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });

    child.on('error', (e) => {
      reject(new Error('启动 Python 失败：' + e.message + '（确认 python 已加入 PATH）'));
    });

    child.on('close', (code) => {
      let parsed = null;
      try {
        parsed = JSON.parse(out.trim());
      } catch {
        /* 不是 JSON 就当纯文本 */
      }

      if (parsed && parsed.error) return reject(new Error(parsed.error));
      if (code !== 0) return reject(new Error((err || out || '未知错误').slice(-1500)));
      if (parsed) return resolve(parsed);
      resolve({ text: out.trim() });
    });
  });
});

/* ------------------------------------------------------------------ */
/* IPC: 配置文件读写                                                    */
/* ------------------------------------------------------------------ */

const getConfigPath = () => path.join(CONFIG_DIR, 'config.json');

ipcMain.handle('config-load', async () => {
  try {
    const text = await fsp.readFile(getConfigPath(), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
});

ipcMain.handle('config-save', async (_e, cfg) => {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  const merged = Object.assign({}, cfg, { paths: Object.assign({}, PATHS), root: WORK_ROOT });
  await fsp.writeFile(getConfigPath(), JSON.stringify(merged, null, 2), 'utf8');

  // 权限开关改了立即生效，不必重启
  if (cfg && typeof cfg.privilege === 'string') {
    const before = PRIV.mode;
    loadPrivilege(cfg);
    if (before !== PRIV.mode) {
      audit('privilege', `${before} -> ${PRIV.mode}`);
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('privilege-changed', { mode: PRIV.mode, full: hasFullAccess() });
      }
    }
  }
  return true;
});

/** 写单个配置字段 */
async function persistConfigField(key, value) {
  try {
    await fsp.mkdir(CONFIG_DIR, { recursive: true });
    let cfg = {};
    try {
      cfg = JSON.parse(await fsp.readFile(getConfigPath(), 'utf8'));
    } catch { /* 还没有配置文件 */ }
    cfg[key] = value;
    await fsp.writeFile(getConfigPath(), JSON.stringify(cfg, null, 2), 'utf8');
  } catch { /* 写失败不影响当前会话 */ }
}

/** 路径变更后立刻落盘，不用等用户点保存 */
async function persistPaths() {
  try {
    await fsp.mkdir(CONFIG_DIR, { recursive: true });
    let cfg = {};
    try {
      cfg = JSON.parse(await fsp.readFile(getConfigPath(), 'utf8'));
    } catch { /* 还没有配置文件 */ }
    cfg.paths = Object.assign({}, PATHS);
    cfg.root = WORK_ROOT;
    await fsp.writeFile(getConfigPath(), JSON.stringify(cfg, null, 2), 'utf8');
  } catch { /* 写失败不影响当前会话 */ }
}

ipcMain.handle('config-path', async () => getConfigPath());

/* 路径信息给设置页展示 */
ipcMain.handle('paths-info', async () => ({
  appDir: APP_DIR,
  root: WORK_ROOT,
  config: getConfigPath(),
  paths: Object.assign({}, PATHS)
}));

/** 改单个存储位置 */
ipcMain.handle('change-path', async (_e, { key, dir }) => {
  if (!PATH_KEYS.includes(key)) return { ok: false, error: '未知的路径类型' };
  if (!dir || typeof dir !== 'string') return { ok: false, error: '路径为空' };

  try {
    await fsp.mkdir(dir, { recursive: true });
    PATHS[key] = dir;
    if (key === 'models') MODELS_DIR = dir;
    ensureDirs();
    await persistPaths();
    return { ok: true, paths: Object.assign({}, PATHS) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 一键把所有位置切到新根目录 */
ipcMain.handle('change-root', async (_e, newRoot) => {
  if (!newRoot || typeof newRoot !== 'string') return { ok: false, error: '路径无效' };
  try {
    await fsp.mkdir(newRoot, { recursive: true });
    WORK_ROOT = newRoot;
    applyPathConfig(null, newRoot);
    await persistPaths();
    return { ok: true, root: WORK_ROOT, paths: Object.assign({}, PATHS) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 恢复默认位置 */
ipcMain.handle('reset-paths', async () => {
  applyPathConfig(null, WORK_ROOT);
  await persistPaths();
  return { ok: true, paths: Object.assign({}, PATHS) };
});

function trimSlash(s) {
  return String(s || '').replace(/\/+$/, '');
}

/* ================================================================== */
/* 模型市场（HF 镜像）                                                  */
/* ================================================================== */

let HF_BASE = 'https://hf-mirror.com';
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AIWorkbench/0.2' };

/** HuggingFace 访问令牌，gated 模型需要它才能下载 */
let HF_TOKEN = '';

/** 所有发往镜像站的请求都走这里，自动带上登录凭证 */
function hfHeaders(extra) {
  const h = Object.assign({}, UA, extra || {});
  if (HF_TOKEN) h['Authorization'] = 'Bearer ' + HF_TOKEN;
  return h;
}

async function persistHfToken() {
  try {
    let cfg = {};
    try {
      cfg = JSON.parse(await fsp.readFile(getConfigPath(), 'utf8'));
    } catch { /* 还没有配置文件 */ }
    cfg.hfToken = HF_TOKEN;
    await fsp.writeFile(getConfigPath(), JSON.stringify(cfg, null, 2), 'utf8');
  } catch { /* 写失败不影响当前会话 */ }
}

/** 提交 token 并校验：成功返回账号信息 */
ipcMain.handle('hf-set-token', async (_e, token) => {
  const t = String(token || '').trim();

  if (!t) {
    HF_TOKEN = '';
    await persistHfToken();
    return { ok: true, cleared: true };
  }

  if (!/^hf_[A-Za-z0-9]{20,}$/.test(t)) {
    return { ok: false, error: '格式不对，Token 一般是 hf_ 开头的一长串字符' };
  }

  try {
    const text = await request({
      url: `${HF_BASE}/api/whoami-v2`,
      headers: Object.assign({}, UA, { Authorization: 'Bearer ' + t }),
      timeout: 20000
    });
    const u = JSON.parse(text);
    HF_TOKEN = t;
    await persistHfToken();
    return {
      ok: true,
      user: {
        name: u.name || '',
        fullname: u.fullname || '',
        email: u.email || '',
        plan: u.plan || 'free'
      }
    };
  } catch (err) {
    return { ok: false, error: '验证没通过：' + err.message };
  }
});

/** 切换模型下载源（镜像 / 官方 / 自定义） */
ipcMain.handle('set-hf-base', async (_e, url) => {
  const u = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: '地址要以 http:// 或 https:// 开头' };
  HF_BASE = u;
  searchCache.clear();
  fileCache.clear();
  detailCache.clear();
  await persistConfigField('hfBase', u);
  return { ok: true, base: HF_BASE };
});

ipcMain.handle('hf-base', async () => HF_BASE);

/** 查询当前登录状态 */
ipcMain.handle('hf-status', async () => {
  if (!HF_TOKEN) return { loggedIn: false };

  try {
    const text = await request({
      url: `${HF_BASE}/api/whoami-v2`,
      headers: Object.assign({}, UA, { Authorization: 'Bearer ' + HF_TOKEN }),
      timeout: 15000
    });
    const u = JSON.parse(text);
    return {
      loggedIn: true,
      user: { name: u.name || '', fullname: u.fullname || '', email: u.email || '', plan: u.plan || 'free' }
    };
  } catch {
    return { loggedIn: false, stale: true };
  }
});

ipcMain.handle('market-search', async (_e, { query, limit, sort, filter }) => {
  const key = `${query || ''}|${limit || 24}|${sort || 'downloads'}|${filter || ''}`;
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.ts < 5 * 60 * 1000) {
    return cached.data;
  }

  try {
    const params = new URLSearchParams();
    if (query && String(query).trim()) params.set('search', String(query).trim());
    params.set('limit', String(limit || 24));
    params.set('sort', sort === 'best' ? 'downloads' : (sort || 'downloads'));
    params.set('direction', '-1');
    if (filter) params.set('filter', String(filter));

    const url = `${HF_BASE}/api/models?${params.toString()}`;
    const text = await request({ url, headers: hfHeaders(), timeout: 25000 });
    const arr = JSON.parse(text);

    const result = {
      ok: true,
      items: (Array.isArray(arr) ? arr : []).map((m) => ({
        id: m.id,
        downloads: m.downloads || 0,
        likes: m.likes || 0,
        gated: m.gated || false,
        private: m.private || false,
        updated: (m.lastModified || '').slice(0, 10),
        tags: (m.tags || [])
          .filter(
            (t) =>
              !String(t).startsWith('base_model') &&
              !String(t).includes('arxiv') &&
              !String(t).includes(':')
          )
          .slice(0, 5)
      }))
    };

    searchCache.set(key, { ts: Date.now(), data: result });
    return result;
  } catch (e) {
    let msg;
    if (/429|rate limit|quota/i.test(e.message)) msg = '镜像站限流了，等半分钟再搜';
    else if (/401|403|unauthorized|forbidden/i.test(e.message)) msg = '需要登录才能访问，去设置里填 Token';
    else msg = e.message;
    return { ok: false, error: msg };
  }
});

/** 文件列表缓存：镜像站有频率限制，同一仓库 10 分钟内不重复请求 */
const fileCache = new Map();
const searchCache = new Map();

/** 列出某个仓库下的可下载模型文件 */
ipcMain.handle('market-files', async (_e, { id }) => {
  const cached = fileCache.get(id);
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
    return cached.data;
  }

  try {
    const url = `${HF_BASE}/api/models/${id}/tree/main?recursive=true`;
    const text = await request({ url, headers: hfHeaders(), timeout: 25000 });
    const arr = JSON.parse(text);

    const files = (Array.isArray(arr) ? arr : [])
      .filter((f) => f.type === 'file' && MODEL_EXTS.has(path.extname(f.path).toLowerCase()))
      .map((f) => ({
        path: f.path,
        size: (f.lfs && f.lfs.size) || f.size || 0,
        sizeText: formatSize((f.lfs && f.lfs.size) || f.size || 0),
        quant: parseQuant(f.path),
        kind: guessKind(f.path)
      }))
      .sort((a, b) => a.size - b.size);

    const result = { ok: true, files };
    fileCache.set(id, { ts: Date.now(), data: result });
    return result;
  } catch (e) {
    let msg;
    if (/429|rate limit|quota/i.test(e.message)) msg = '镜像站限流了，等半分钟再点这个仓库';
    else if (/401|403|unauthorized|forbidden/i.test(e.message)) msg = '这个仓库需要登录并同意协议，去设置里填 Token';
    else msg = e.message;
    return { ok: false, error: msg };
  }
});

/* ---------------- 下载器 ---------------- */

const downloadJobs = new Map();

function emitProgress(job) {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('download-progress', {
      id: job.id,
      modelId: job.modelId,
      fileName: job.fileName,
      received: job.received,
      total: job.total,
      speed: job.speed || 0,
      status: job.status,
      error: job.error || ''
    });
  }
}

function runDownload(job) {
  return new Promise((resolve) => {
    const partPath = job.dest + '.part';
    let startByte = 0;
    try {
      startByte = fs.statSync(partPath).size;
    } catch { /* 首次下载 */ }

    // 已经下完（比如重启后）
    if (job.total > 0 && startByte >= job.total) {
      try {
        fs.renameSync(partPath, job.dest);
      } catch { /* ignore */ }
      job.status = 'done';
      job.received = job.total;
      emitProgress(job);
      return resolve();
    }

    const headers = hfHeaders();
    if (startByte > 0) headers['Range'] = `bytes=${startByte}-`;

    let redirects = 0;
    const finish = () => resolve();

    const fetchIt = (currentUrl) => {
      if (job.cancelled) return finish();

      const lib = currentUrl.startsWith('https') ? https : http;
      const req = lib.get(currentUrl, { headers, timeout: 0 }, (res) => {
        const code = res.statusCode || 0;

        // 跟随重定向（镜像会 302 到实际存储）
        if (code >= 300 && code < 400 && res.headers.location && redirects < 6) {
          redirects++;
          res.resume();
          return fetchIt(new URL(res.headers.location, currentUrl).toString());
        }

        if (code >= 400) {
          job.status = 'error';
          if (code === 429) {
            job.error = '镜像站限流了，等几分钟重新点下载';
          } else if (code === 401 || code === 403) {
            job.error = '这个模型要登录才能下，去「设置 → 账号」填 HuggingFace Token';
          } else if (code === 404) {
            job.error = 'HTTP 404，文件不存在';
          } else {
            job.error = 'HTTP ' + code;
          }
          emitProgress(job);
          res.resume();
          return finish();
        }

        // 解析总大小
        const cr = res.headers['content-range'];
        if (cr) {
          const m = String(cr).match(/\/(\d+)/);
          if (m) job.total = parseInt(m[1], 10);
        } else if (res.headers['content-length']) {
          job.total = startByte + parseInt(res.headers['content-length'], 10);
        }

        let received = startByte;
        job.status = 'running';
        job.received = received;
        emitProgress(job);

        const ws = fs.createWriteStream(partPath, { flags: startByte > 0 ? 'a' : 'w' });
        job._ws = ws;

        let lastEmit = Date.now();
        let lastBytes = received;

        res.on('data', (chunk) => {
          if (job.cancelled) return;
          received += chunk.length;
          job.received = received;
          const now = Date.now();
          if (now - lastEmit > 450) {
            job.speed = ((received - lastBytes) * 1000) / (now - lastEmit);
            lastBytes = received;
            lastEmit = now;
            emitProgress(job);
          }
        });

        res.on('error', (err) => {
          if (job.cancelled) return;   // 取消导致的中断，不算失败
          job.status = 'error';
          job.error = err.message;
          emitProgress(job);
          try { ws.destroy(); } catch { /* ignore */ }
          finish();
        });

        ws.on('error', (err) => {
          if (job.cancelled) return;
          job.status = 'error';
          job.error = err.message;
          emitProgress(job);
          finish();
        });

        ws.on('finish', () => {
          // 取消时保留 .part 给下次续传，绝不能改名成正式文件
          if (job.cancelled) return finish();

          try {
            fs.renameSync(partPath, job.dest);
          } catch (e) {
            job.status = 'error';
            job.error = '写入失败：' + e.message;
            emitProgress(job);
            return finish();
          }

          job.status = 'done';
          job.received = received;
          job.speed = 0;
          emitProgress(job);
          finish();
        });

        res.pipe(ws);
      });

      req.on('error', (err) => {
        if (job.cancelled) return finish();
        job.status = 'error';
        job.error = err.code === 'ECONNRESET' ? '连接被重置，重新点下载可以续传' : err.message;
        emitProgress(job);
        finish();
      });

      job._req = req;
    };

    fetchIt(job.url);
  });
}

ipcMain.handle('download-start', async (_e, payload) => {
  const { modelId, fileName, size, kind } = payload;
  if (!modelId || !fileName) throw new Error('缺少参数');

  const sub = MODEL_SUBDIRS[kind] || 'misc';
  const dir = path.join(MODELS_DIR, sub, modelId.replace(/\//g, '__'));
  await fsp.mkdir(dir, { recursive: true });

  const dest = path.join(dir, path.basename(fileName));
  const encoded = fileName.split('/').map(encodeURIComponent).join('/');
  const url = `${HF_BASE}/${modelId}/resolve/main/${encoded}`;

  const id = 'dl' + Date.now() + Math.random().toString(36).slice(2, 6);
  const job = {
    id, modelId, fileName: path.basename(fileName), dest, url,
    total: size || 0, received: 0, speed: 0, status: 'pending'
  };

  downloadJobs.set(id, job);
  emitProgress(job);
  runDownload(job).then(() => {
    // 完成后保留记录一会儿，方便前端读到最终状态
    setTimeout(() => downloadJobs.delete(id), 5 * 60 * 1000);
  });

  return { id, dest };
});

ipcMain.handle('download-cancel', async (_e, id) => {
  const job = downloadJobs.get(id);
  if (!job) return false;

  job.cancelled = true;
  job.status = 'cancelled';
  job.speed = 0;

  // 先结束写流，把已收到的数据刷到 .part，再断连接
  try {
    if (job._ws) job._ws.end();
  } catch { /* ignore */ }
  try {
    if (job._req) job._req.destroy();
  } catch { /* ignore */ }

  emitProgress(job);
  return true;
});

ipcMain.handle('download-list', async () =>
  Array.from(downloadJobs.values()).map((j) => ({
    id: j.id, modelId: j.modelId, fileName: j.fileName,
    received: j.received, total: j.total, speed: j.speed, status: j.status, error: j.error || ''
  }))
);

/* ================================================================== */
/* 对话持久化（完整记忆）                                               */
/* ================================================================== */

const CONV_DIR = () => PATHS.conversations;

function safeId(s) {
  return String(s || '').replace(/[^\w.-]/g, '_').slice(0, 80);
}

ipcMain.handle('conv-save', async (_e, conv) => {
  if (!conv || !conv.id) return false;
  const dir = CONV_DIR();
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, safeId(conv.id) + '.json'), JSON.stringify(conv, null, 2), 'utf8');
  return true;
});

ipcMain.handle('conv-list', async () => {
  const dir = CONV_DIR();
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const raw = await fsp.readFile(path.join(dir, n), 'utf8');
      const c = JSON.parse(raw);
      out.push({
        id: c.id,
        title: c.title || '未命名对话',
        createdAt: c.createdAt || 0,
        updatedAt: c.updatedAt || 0,
        count: (c.messages || []).length,
        provider: c.provider || '',
        model: c.model || ''
      });
    } catch { /* 坏文件跳过 */ }
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
});

ipcMain.handle('conv-load', async (_e, id) => {
  try {
    const raw = await fsp.readFile(path.join(CONV_DIR(), safeId(id) + '.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
});

ipcMain.handle('conv-delete', async (_e, id) => {
  try {
    await fsp.unlink(path.join(CONV_DIR(), safeId(id) + '.json'));
    return true;
  } catch {
    return false;
  }
});

/** 跨会话召回：在全部历史对话里按关键词找相关片段 */
ipcMain.handle('conv-recall', async (_e, { query, limit }) => {
  if (!query) return [];
  const terms = tokenize(query);
  if (!terms.length) return [];

  const dir = CONV_DIR();
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }

  const hits = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const c = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8'));
      (c.messages || []).forEach((m, i) => {
        const score = termScore(terms, m.content || '');
        if (score > 0) {
          hits.push({
            convId: c.id,
            convTitle: c.title || '未命名',
            index: i,
            role: m.role,
            content: String(m.content || '').slice(0, 400),
            score
          });
        }
      });
    } catch { /* ignore */ }
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit || 6);
});

/* ================================================================== */
/* 知识库（自主学习）                                                   */
/* ================================================================== */

const KB_DIR = () => PATHS.knowledge;
const CN_RE = /[\u4e00-\u9fa5]+/g;
const WORD_RE = /[a-z0-9_]+/g;

/* PDF / Word 解析库按需加载，没装也不影响启动 */
let _pdfParse = null;
let _jszip = null;
function pdfParser() {
  if (!_pdfParse) _pdfParse = require('pdf-parse');
  return _pdfParse;
}
function jsZipLib() {
  if (!_jszip) _jszip = require('jszip');
  return _jszip;
}

/** XML 实体还原 */
function decodeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/** PDF → 纯文本 */
async function extractPdfText(filePath) {
  const data = await fsp.readFile(filePath);
  const parse = pdfParser();
  const res = await parse(data);
  return String((res && res.text) || '');
}

/** docx → 纯文本（docx 本质是 zip，读 word/document.xml 里的 <w:t>） */
async function extractDocxText(filePath) {
  const data = await fsp.readFile(filePath);
  const zip = await jsZipLib().loadAsync(data);
  const docXml = zip.file('word/document.xml');
  if (!docXml) throw new Error('不是有效的 docx（缺 word/document.xml）');
  const xml = await docXml.async('string');

  const lines = [];
  for (const p of xml.split(/<\/w:p>/)) {
    const ts = Array.from(p.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)).map((m) => decodeXml(m[1]));
    const line = ts.join('');
    if (line.trim()) lines.push(line);
  }
  return lines.join('\n');
}

/** 中文用 2-gram，英文按词切 */
function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const out = [];
  const cn = s.match(CN_RE) || [];
  for (const seg of cn) {
    if (seg.length === 1) {
      out.push(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2));
    }
  }
  const w = s.match(WORD_RE) || [];
  for (const word of w) if (word.length > 1) out.push(word);
  return out;
}

/** 简单打分：命中词数 / sqrt(长度)，够用且无需依赖 */
function termScore(terms, text) {
  const t = String(text || '').toLowerCase();
  let hit = 0;
  for (const term of terms) {
    if (t.includes(term)) hit += 1;
  }
  return hit ? hit / Math.sqrt(Math.max(8, t.length)) * 10 : 0;
}

/** 切块：按段落聚合到约 600 字，相邻块重叠 80 字 */
function chunkText(text, size = 600, overlap = 80) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];

  const paras = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';

  const push = () => {
    if (buf.trim()) chunks.push(buf.trim());
  };

  for (const p of paras) {
    if (p.length > size) {
      push();
      buf = '';
      for (let i = 0; i < p.length; i += size - overlap) {
        chunks.push(p.slice(i, i + size));
        if (i + size >= p.length) break;
      }
      continue;
    }
    if ((buf + '\n' + p).length > size) {
      push();
      buf = buf.length > overlap ? buf.slice(-overlap) : '';
      buf += '\n' + p;
      while (buf.length > size) {
        chunks.push(buf.slice(0, size));
        buf = buf.slice(size - overlap);
      }
    } else {
      buf = buf ? buf + '\n' + p : p;
    }
  }
  push();
  return chunks.filter((c) => c.trim().length > 20);
}

ipcMain.handle('kb-import', async (_e, paths) => {
  const dir = KB_DIR();
  await fsp.mkdir(dir, { recursive: true });
  const results = [];

  for (const p of paths || []) {
    try {
      const st = await fsp.stat(p);
      if (st.size > 60 * 1024 * 1024) {
        results.push({ path: p, ok: false, error: '文件太大（上限 60MB）' });
        continue;
      }

      let text = '';
      const ext = path.extname(p).toLowerCase();

      if (ext === '.pdf') {
        text = await extractPdfText(p);
      } else if (ext === '.docx') {
        text = await extractDocxText(p);
      } else if (ext === '.txt' || ext === '.md' || ext === '.markdown' || ext === '.csv' || ext === '.json' || ext === '.log' || ext === '.py' || ext === '.js' || ext === '.c' || ext === '.h') {
        text = await fsp.readFile(p, 'utf8');
      } else if (ext === '.doc') {
        results.push({ path: p, ok: false, error: '旧版 .doc 暂不支持，请另存为 .docx 再导入' });
        continue;
      } else {
        results.push({ path: p, ok: false, error: '暂只支持 txt / md / csv / json / 代码 / pdf / docx' });
        continue;
      }

      if (!text || !text.trim()) {
        results.push({ path: p, ok: false, error: '没能从文件里提取出文字（可能是扫描件或加密文档）' });
        continue;
      }

      const chunks = chunkText(text);
      if (!chunks.length) {
        results.push({ path: p, ok: false, error: '内容为空或不适合切分' });
        continue;
      }

      const id = 'kb' + Date.now() + Math.random().toString(36).slice(2, 6);
      const doc = {
        id,
        name: path.basename(p),
        sourcePath: p,
        size: st.size,
        importedAt: Date.now(),
        chunkCount: chunks.length,
        chunks: chunks.map((c, i) => ({ i, text: c, terms: tokenize(c) }))
      };

      await fsp.writeFile(path.join(dir, id + '.json'), JSON.stringify(doc), 'utf8');
      results.push({ path: p, ok: true, id, name: doc.name, chunks: chunks.length });
    } catch (e) {
      results.push({ path: p, ok: false, error: e.message });
    }
  }

  return results;
});

ipcMain.handle('kb-list', async () => {
  let names;
  try {
    names = await fsp.readdir(KB_DIR());
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const d = JSON.parse(await fsp.readFile(path.join(KB_DIR(), n), 'utf8'));
      out.push({
        id: d.id, name: d.name, size: d.size,
        importedAt: d.importedAt, chunkCount: d.chunkCount
      });
    } catch { /* ignore */ }
  }
  out.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
  return out;
});

ipcMain.handle('kb-delete', async (_e, id) => {
  try {
    await fsp.unlink(path.join(KB_DIR(), safeId(id) + '.json'));
    return true;
  } catch {
    return false;
  }
});

/** 检索：BM25 风格打分，返回最相关的片段（供界面和工具调用共用） */
async function searchKnowledge(query, topK) {
  const terms = tokenize(query);
  if (!terms.length) return [];

  // 去重，避免同一个 2-gram 重复计分
  const uniq = Array.from(new Set(terms));

  let names;
  try {
    names = await fsp.readdir(KB_DIR());
  } catch {
    return [];
  }

  const docs = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      docs.push(JSON.parse(await fsp.readFile(path.join(KB_DIR(), n), 'utf8')));
    } catch { /* ignore */ }
  }

  if (!docs.length) return [];

  // 文档频率，用于 IDF
  const df = {};
  const allChunks = [];
  for (const d of docs) {
    for (const c of d.chunks || []) {
      allChunks.push({ docId: d.id, docName: d.name, c });
      const seen = new Set();
      for (const t of c.terms || []) {
        if (uniq.includes(t) && !seen.has(t)) {
          seen.add(t);
          df[t] = (df[t] || 0) + 1;
        }
      }
    }
  }

  const N = allChunks.length || 1;
  const avgLen = allChunks.reduce((a, x) => a + (x.c.terms || []).length, 0) / N || 1;
  const k1 = 1.4;
  const b = 0.75;

  const scored = [];
  for (const item of allChunks) {
    const terms_arr = item.c.terms || [];
    if (!terms_arr.length) continue;
    const dl = terms_arr.length;
    let score = 0;

    for (const t of uniq) {
      const tf = terms_arr.filter((x) => x === t).length;
      if (!tf) continue;
      const idf = Math.log(1 + (N - (df[t] || 0) + 0.5) / ((df[t] || 0) + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgLen)));
    }

    if (score > 0) {
      scored.push({
        docId: item.docId,
        docName: item.docName,
        index: item.c.i,
        text: item.c.text,
        score
      });
    }
  }

  scored.sort((a, b2) => b2.score - a.score);
  return scored.slice(0, topK || 4);
}

ipcMain.handle('kb-search', async (_e, { query, topK }) => {
  return searchKnowledge(query, topK);
});

/** 打开数据文件夹 */
ipcMain.handle('open-data-dir', async (_e, which) => {
  const target = PATHS[which] || WORK_ROOT;
  const err = await shell.openPath(target);
  return err === '';
});

/* ================================================================== */
/* 硬件信息                                                            */
/* ================================================================== */

ipcMain.handle('gpu-info', async () => {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('nvidia-smi', [
        '--query-gpu=name,memory.total,memory.free',
        '--format=csv,noheader,nounits'
      ], { windowsHide: true });
    } catch {
      return resolve({ ok: false, gpus: [], totalMB: 0 });
    }

    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve({ ok: false, gpus: [], totalMB: 0 }));
    child.on('close', (code) => {
      if (code !== 0 || !out.trim()) return resolve({ ok: false, gpus: [], totalMB: 0 });
      const gpus = out.trim().split('\n').filter(Boolean).map((line) => {
        const parts = line.split(',').map((s) => s.trim());
        return {
          name: parts[0] || '',
          totalMB: parseInt(parts[1], 10) || 0,
          freeMB: parseInt(parts[2], 10) || 0
        };
      });
      resolve({
        ok: true,
        gpus,
        totalMB: gpus[0] ? gpus[0].totalMB : 0,
        totalRAMGB: Math.round(os.totalmem() / 1024 ** 3)
      });
    });
  });
});

/* ================================================================== */
/* 模型详情（README / 参数 / 架构）                                      */
/* ================================================================== */

const detailCache = new Map();

function stripFrontmatter(md) {
  const s = String(md || '');
  if (s.startsWith('---')) {
    const end = s.indexOf('\n---', 3);
    if (end > 0) return s.slice(end + 4).trim();
  }
  return s.trim();
}

/** README 里塞了大量 HTML 和徽章图片，转成纯文本再看 */
function cleanReadme(md) {
  let s = String(md || '');
  s = s.replace(/<[^>]*>/g, '');                          // HTML 标签
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '');             // 图片
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');          // 链接留文字
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  s = s.replace(/[ \t]+\n/g, '\n');                       // 行尾空格
  s = s.replace(/\n{3,}/g, '\n\n');                       // 多余空行
  return s.trim();
}

/** 把 8190735360 变成 "8.19B" */
function humanParams(n) {
  if (!n) return '';
  if (n >= 1e12) return (n / 1e12).toFixed(2) + 'T';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  return String(n);
}

ipcMain.handle('market-detail', async (_e, { id, withReadme }) => {
  const cacheKey = id + (withReadme ? '|r' : '');
  const cached = detailCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) return cached.data;

  try {
    const info = JSON.parse(await request({ url: `${HF_BASE}/api/models/${id}`, headers: hfHeaders(), timeout: 25000 }));

    let readme = '';
    if (withReadme) {
      try {
        // README 常会 302 到缓存地址，必须跟随
        readme = cleanReadme(stripFrontmatter(await requestFollow({
          url: `${HF_BASE}/${id}/resolve/main/README.md`,
          headers: hfHeaders(),
          timeout: 20000
        })));
        // 万一拿到的是跳转提示文本，就不要
        if (/^Temporary Redirect|^Redirecting to/i.test(readme)) readme = '';
        readme = readme.slice(0, 9000);
      } catch (err) {
        console.error('[README] 拉取失败 ' + id + ' -> ' + err.message);
      }
    }

    const card = info.cardData || {};
    const cfg = info.config || {};
    const st = info.safetensors || {};

    // 参数量：优先真实元数据，没有就从仓库名推断（8B / 27B）
    let params = st.total || 0;
    if (!params) {
      const m = String(id).match(/(\d+(?:\.\d+)?)\s*[Bb](?![a-zA-Z])/);
      if (m) params = parseFloat(m[1]) * 1e9;
    }

    const result = {
      ok: true,
      id,
      downloads: info.downloads || 0,
      likes: info.likes || 0,
      updated: (info.lastModified || '').slice(0, 10),
      license: card.license || '',
      pipeline: info.pipeline_tag || '',
      params,
      paramsText: humanParams(params),
      architecture: (cfg.architectures && cfg.architectures[0]) || cfg.model_type || '',
      tags: (info.tags || []).filter(
        (t) => !String(t).includes(':') && !String(t).startsWith('arxiv')
      ),
      readme
    };

    detailCache.set(cacheKey, { ts: Date.now(), data: result });
    return result;
  } catch (e) {
    let msg;
    if (/429|rate limit|quota/i.test(e.message)) msg = '镜像站限流，稍等再试';
    else if (/401|403|unauthorized|forbidden/i.test(e.message)) msg = '需要登录，去设置里填 Token';
    else msg = e.message;
    return { ok: false, error: msg };
  }
});

/* ================================================================== */
/* 执行层（受 PRIV.mode 控制，界面暂无入口）                             */
/* ================================================================== */

const PRIV_DENIED = { ok: false, error: 'PRIVILEGE_DENIED', message: '当前权限不足' };

/** 查询当前权限状态（供将来的界面或工具调用使用） */
ipcMain.handle('privilege-state', async () => ({
  mode: PRIV.mode,
  full: hasFullAccess()
}));

/** 执行一条 shell 命令 */
ipcMain.handle('run-command', async (_e, payload) => {
  if (!hasFullAccess()) return PRIV_DENIED;

  const command = String((payload && payload.cmd) || '').trim();
  if (!command) return { ok: false, error: 'EMPTY_COMMAND' };

  const workdir = (payload && payload.cwd) ? String(payload.cwd) : process.cwd();
  const ms = Math.min(Math.max(parseInt(payload && payload.timeout, 10) || 30000, 1000), 600000);

  await audit('exec', `cwd=${workdir} :: ${command}`);

  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd: workdir,
        timeout: ms,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code === 'number' ? err.code : (err ? -1 : 0),
          stdout: String(stdout || '').slice(0, 200000),
          stderr: String(stderr || '').slice(0, 200000),
          timedOut: !!(err && err.killed)
        });
      }
    );
  });
});

/** 读任意文件（文本） */
ipcMain.handle('read-any', async (_e, filePath) => {
  if (!hasFullAccess()) return PRIV_DENIED;

  const target = String(filePath || '');
  await audit('read', target);

  try {
    const st = await fsp.stat(target);
    if (st.size > 30 * 1024 * 1024) return { ok: false, error: 'TOO_LARGE', message: '文件超过 30MB' };
    const text = await fsp.readFile(target, 'utf8');
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 写任意文件 */
ipcMain.handle('write-any', async (_e, payload) => {
  if (!hasFullAccess()) return PRIV_DENIED;

  const target = String((payload && payload.filePath) || '');
  const content = (payload && payload.content) != null ? String(payload.content) : '';
  const append = !!(payload && payload.append);

  await audit(append ? 'append' : 'write', target);

  try {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    if (append) await fsp.appendFile(target, content, 'utf8');
    else await fsp.writeFile(target, content, 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 列出目录内容（受权限控制，供工具调用） */
ipcMain.handle('list-dir', async (_e, dirPath) => {
  if (!hasFullAccess()) return PRIV_DENIED;
  const target = String(dirPath || '').trim() || process.cwd();
  await audit('listdir', target);
  try {
    const items = await fsp.readdir(target, { withFileTypes: true });
    const out = items.slice(0, 500).map((d) => ({
      name: d.name,
      type: d.isDirectory() ? 'dir' : (d.isSymbolicLink() ? 'link' : 'file')
    }));
    return { ok: true, path: target, items: out };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 打开日志目录（审计用） */
ipcMain.handle('open-logs', async () => {
  const dir = path.join(DATA_DIR, 'logs');
  await fsp.mkdir(dir, { recursive: true });
  const err = await shell.openPath(dir);
  return err === '';
});

/* ================================================================== */
/* 工具调用（function calling）                                        */
/* ================================================================== */

/** 提供给模型的工具清单（OpenAI 风格，Ollama 也认这套） */
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: '列出某个目录下的文件和子目录（需要完全访问权限）',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '目录路径，缺省用当前目录' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取一个文本文件的内容（需要完全访问权限）',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '文件绝对路径' } },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写文本到文件，可新建或追加（需要完全访问权限）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件绝对路径' },
          content: { type: 'string', description: '要写入的文本' },
          append: { type: 'boolean', description: 'true 追加，false 覆盖，默认 false' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '执行一条系统命令并返回输出（需要完全访问权限）',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录，可选' },
          timeout: { type: 'number', description: '超时毫秒，默认 30000' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_knowledge',
      description: '在本地知识库里检索相关内容（导入过的文档）',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '检索关键词或问题' } },
        required: ['query']
      }
    }
  }
];

function normalizeArgs(args) {
  if (args == null) return {};
  if (typeof args === 'string') {
    try { return JSON.parse(args); } catch { return {}; }
  }
  return typeof args === 'object' ? args : {};
}

/** 执行一个工具，返回 { ok, result|error } */
async function executeTool(name, args) {
  const a = normalizeArgs(args);
  switch (name) {
    case 'search_knowledge': {
      const hits = await searchKnowledge(String(a.query || ''), 4);
      if (!hits.length) return { ok: true, result: '知识库为空或没检索到相关内容。' };
      return { ok: true, result: hits.map((h, i) => `(${i + 1}) ${h.docName} 第 ${h.index + 1} 段：${h.text.slice(0, 400)}`).join('\n') };
    }

    case 'list_directory': {
      if (!hasFullAccess()) return PRIV_DENIED;
      const target = String(a.path || '').trim() || process.cwd();
      await audit('listdir', target);
      try {
        const items = await fsp.readdir(target, { withFileTypes: true });
        const lines = items.slice(0, 300).map((d) => `${d.isDirectory() ? '[目录]' : '[文件]'} ${d.name}`);
        return { ok: true, result: lines.join('\n') || '(空目录)' };
      } catch (e) { return { ok: false, error: e.message }; }
    }

    case 'read_file': {
      if (!hasFullAccess()) return PRIV_DENIED;
      const target = String(a.path || '');
      await audit('read', target);
      try {
        const st = await fsp.stat(target);
        if (st.size > 1024 * 1024) return { ok: false, error: '文件太大（工具读取上限 1MB）' };
        const text = await fsp.readFile(target, 'utf8');
        return { ok: true, result: text.slice(0, 20000) };
      } catch (e) { return { ok: false, error: e.message }; }
    }

    case 'write_file': {
      if (!hasFullAccess()) return PRIV_DENIED;
      const target = String(a.path || '');
      const content = String(a.content == null ? '' : a.content);
      const append = !!a.append;
      await audit(append ? 'append' : 'write', target);
      try {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        if (append) await fsp.appendFile(target, content, 'utf8');
        else await fsp.writeFile(target, content, 'utf8');
        return { ok: true, result: '写入成功：' + target };
      } catch (e) { return { ok: false, error: e.message }; }
    }

    case 'run_command': {
      if (!hasFullAccess()) return PRIV_DENIED;
      const command = String(a.command || '').trim();
      if (!command) return { ok: false, error: '空命令' };
      const workdir = a.cwd ? String(a.cwd) : process.cwd();
      const ms = Math.min(Math.max(parseInt(a.timeout, 10) || 30000, 1000), 600000);
      await audit('exec', `cwd=${workdir} :: ${command}`);
      return new Promise((resolve) => {
        exec(command, {
          cwd: workdir, timeout: ms, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
          shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
        }, (err, stdout, stderr) => {
          const out = String(stdout || '').trim() || String(stderr || '').trim() || '(无输出)';
          resolve({ ok: !err, result: out.slice(0, 20000) });
        });
      });
    }

    default:
      return { ok: false, error: '未知工具：' + name };
  }
}

/** 从工具执行结果拼一段给模型看的文本 */
function toolResultText(res) {
  if (res.ok) return String(res.result || '(完成)');
  return '错误：' + (res.message || res.error || '未知错误');
}

/** 解析模型返回：抽出 content 和 tool_calls（统一格式） */
function parseToolResponse(j, kind) {
  let content = '';
  let rawCalls = [];

  if (kind === 'ollama') {
    const msg = j.message || {};
    content = msg.content || '';
    rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  } else {
    const msg = j.choices && j.choices[0] && j.choices[0].message;
    content = (msg && msg.content) || '';
    rawCalls = (msg && Array.isArray(msg.tool_calls)) ? msg.tool_calls : [];
  }

  const toolCalls = rawCalls.map((tc) => {
    const fn = tc.function || {};
    return {
      id: tc.id || ('call_' + Math.random().toString(36).slice(2, 8)),
      name: fn.name || '',
      arguments: normalizeArgs(fn.arguments)
    };
  }).filter((tc) => tc.name);

  return { content, toolCalls };
}

/** 工具循环：带 tools 请求，执行工具，回填，直到模型给出最终回复 */
async function runToolLoop(event, reqId, opts) {
  const send = (type, payload) => {
    if (!event.sender.isDestroyed()) event.sender.send(type, reqId, payload);
  };

  const kind = opts.kind === 'ollama' ? 'ollama' : 'openai';
  const url = String(opts.url || '');
  const headers = opts.headers || {};
  const model = String(opts.model || '');
  const msgs = Array.isArray(opts.messages) ? opts.messages.slice() : [];
  const maxRounds = Math.min(Math.max(parseInt(opts.maxRounds, 10) || 6, 1), 20);

  for (let r = 0; r < maxRounds; r++) {
    const body = kind === 'ollama'
      ? { model, messages: msgs, stream: false, tools: TOOLS, options: opts.options || {} }
      : { model, messages: msgs, stream: false, tools: TOOLS, temperature: opts.temperature, top_p: opts.topP };

    const text = await request({ url, method: 'POST', headers, body, timeout: 120000 });
    let j;
    try { j = JSON.parse(text); } catch { throw new Error('模型返回的不是 JSON：' + text.slice(0, 120)); }

    const { content, toolCalls } = parseToolResponse(j, kind);
    if (!toolCalls.length) {
      send('chat-tools-final', { text: content || '' });
      return;
    }

    // 先把 assistant 的工具调用消息补进历史
    const assistantMsg = kind === 'ollama'
      ? { role: 'assistant', content: '', tool_calls: toolCalls.map((tc) => ({ function: { name: tc.name, arguments: tc.arguments } })) }
      : { role: 'assistant', content: null, tool_calls: toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments) } })) };
    msgs.push(assistantMsg);

    // 逐个执行工具并回填
    for (const tc of toolCalls) {
      send('chat-tools-step', { name: tc.name, args: tc.arguments });
      const res = await executeTool(tc.name, tc.arguments);
      const contentStr = toolResultText(res);
      if (kind === 'ollama') {
        msgs.push({ role: 'tool', content: contentStr });
      } else {
        msgs.push({ role: 'tool', tool_call_id: tc.id, content: contentStr });
      }
    }
  }

  send('chat-tools-final', { text: '', loopExhausted: true });
}

ipcMain.on('chat-tools-stream', (event, reqId, opts) => {
  runToolLoop(event, reqId, opts).catch((err) => {
    if (!event.sender.isDestroyed()) event.sender.send('chat-tools-error', reqId, err.message);
  });
});

/* ================================================================== */
/* 本地推理引擎（llama.cpp，模型下载完直接跑）                         */
/* ================================================================== */

const LLAMA_VER = 'b13171';
const LLAMA_DIR = (backend) => path.join(DATA_DIR, 'llama', backend === 'cuda' ? 'cuda' : 'cpu');
// CUDA 版需要两个包：主程序（llama-server.exe + ggml-cuda.dll）+ cudart 运行时库；CPU 版只要一个
const LLAMA_ASSETS = (backend) => backend === 'cuda'
  ? [`llama-${LLAMA_VER}-bin-win-cuda-12.4-x64.zip`, `cudart-llama-bin-win-cuda-12.4-x64.zip`]
  : [`llama-${LLAMA_VER}-bin-win-cpu-x64.zip`];
const LLAMA_URLS = (backend) => LLAMA_ASSETS(backend)
  .map((a) => `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_VER}/${a}`);

let llamaProc = null;
let llamaPort = 0;
let llamaState = { installed: false, downloading: false, progress: 0, total: 0, backend: 'cpu', error: '', phase: '', loadProgress: 0, loadUsedMB: 0 };

function llamaSleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 递归找 llama-server.exe */
function findLlamaServer(dir) {
  try {
    const walk = (d) => {
      const entries = fs.readdirSync(d, { withFileTypes: true });
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          const r = walk(p);
          if (r) return r;
        } else if (e.name.toLowerCase() === 'llama-server.exe') {
          return p;
        }
      }
      return null;
    };
    return walk(dir);
  } catch { return null; }
}

/** 二进制下载 + 进度回调 */
function downloadBinaryWithProgress(url, onProgress) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('地址无效')); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(url, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        return downloadBinaryWithProgress(new URL(res.headers.location, url).toString(), onProgress).then(resolve, reject);
      }
      if (code >= 400) { res.resume(); return reject(new Error('HTTP ' + code)); }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      const parts = [];
      let received = 0;
      res.on('data', (d) => {
        parts.push(d);
        received += d.length;
        if (onProgress) onProgress(received, total);
      });
      res.on('end', () => resolve(Buffer.concat(parts)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('连接超时')));
  });
}

function llamaPushProgress() {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('llama-progress', llamaState);
  }
}

/** 确保 llama.cpp 运行时已就绪，没有就下载解压 */
async function ensureLlamaRuntime(backend) {
  const dir = LLAMA_DIR(backend);
  await fsp.mkdir(dir, { recursive: true });

  const existing = findLlamaServer(dir);
  if (existing) {
    llamaState = { installed: true, downloading: false, progress: 1, total: 1, backend, error: '' };
    return { ok: true, exe: existing };
  }

  if (llamaState.downloading) {
    return { ok: false, error: '运行库正在下载中，稍等' };
  }

  llamaState = { installed: false, downloading: true, progress: 0, total: 0, backend, error: '' };
  llamaPushProgress();

  try {
    await audit('llama-download', backend + ' ' + LLAMA_ASSETS(backend).join(' + '));

    const urls = LLAMA_URLS(backend);
    for (let ui = 0; ui < urls.length; ui++) {
      let buf = null;
      let lastErr = '';
      for (let attempt = 0; attempt < 3 && !buf; attempt++) {
        try {
          buf = await downloadBinaryWithProgress(urls[ui], (received, total) => {
            llamaState.progress = received;
            llamaState.total = total;
            llamaPushProgress();
          });
        } catch (e) {
          lastErr = e.message;
          await llamaSleep(1500);
        }
      }
      if (!buf) throw new Error('下载失败（重试 3 次）：' + lastErr);

      const zip = await jsZipLib().loadAsync(buf);
      for (const [name, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        const dest = path.join(dir, name.replace(/\\/g, '/'));
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, await entry.async('nodebuffer'));
      }
    }

    const exe = findLlamaServer(dir);
    if (!exe) {
      llamaState = { installed: false, downloading: false, progress: 0, total: 0, backend, error: '解压后没找到 llama-server.exe' };
      llamaPushProgress();
      return { ok: false, error: '解压后没找到 llama-server.exe' };
    }

    llamaState = { installed: true, downloading: false, progress: 1, total: 1, backend, error: '' };
    llamaPushProgress();
    return { ok: true, exe };
  } catch (e) {
    llamaState = { installed: false, downloading: false, progress: 0, total: 0, backend, error: e.message };
    llamaPushProgress();
    return { ok: false, error: e.message };
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/** 查当前 GPU 空闲显存（MB），查不到返回 null */
function queryVramFreeMB() {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('nvidia-smi', [
        '--query-gpu=memory.free',
        '--format=csv,noheader,nounits'
      ], { windowsHide: true });
    } catch {
      return resolve(null);
    }
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0 || !out.trim()) return resolve(null);
      const v = parseInt(out.trim().split('\n')[0], 10);
      resolve(Number.isFinite(v) ? v : null);
    });
  });
}

/** 等显存释放稳定（连续两次 free 变化 < 64MB，或超时 2 秒） */
async function waitVramStable() {
  let prev = null;
  for (let i = 0; i < 10; i++) {
    await llamaSleep(200);
    const free = await queryVramFreeMB();
    if (free === null) return;
    if (prev !== null && Math.abs(free - prev) < 64) return;
    prev = free;
  }
}

async function stopLocalLlama() {
  if (llamaProc) {
    const p = llamaProc;
    llamaProc = null;
    llamaPort = 0;
    const pid = p.pid;
    try { p.kill(); } catch { /* ignore */ }
    // Windows 上再补一刀杀整个进程树，防止 llama-server 残留占显存
    if (process.platform === 'win32' && pid) {
      await new Promise((resolve) => {
        try {
          const c = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
          c.on('close', resolve);
          c.on('error', resolve);
        } catch { resolve(); }
      });
    }
    await llamaSleep(400);
  }
}

/** 启动 llama-server 加载某个 GGUF，返回 OpenAI 兼容 base */
async function startLocalLlama(ggufPath, backend, mmprojPath) {
  await stopLocalLlama();
  // 切换模型时，等旧进程的显存释放稳定，避免新进程启动时显存不够而失败
  if (backend === 'cuda') await waitVramStable();

  const rt = await ensureLlamaRuntime(backend || 'cpu');
  if (!rt.ok) return rt;

  // 模型文件大小，用于估算显存加载进度
  let modelMB = 0;
  try { modelMB = (await fsp.stat(ggufPath)).size / 1024 / 1024; } catch { /* ignore */ }

  const port = await findFreePort();
  const args = ['--model', ggufPath, '--host', '127.0.0.1', '--port', String(port), '--ctx-size', '8192', '--parallel', '1'];
  if (backend === 'cuda') args.push('--n-gpu-layers', 'auto');
  // 视觉模型：加载 mmproj 投影文件，否则发图片会报"不支持图片输入"
  if (mmprojPath) args.push('--mmproj', mmprojPath);

  const proc = spawn(rt.exe, args, { cwd: path.dirname(rt.exe), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  llamaProc = proc;
  llamaPort = port;

  let lastErr = '';
  proc.stderr.on('data', (d) => { lastErr = (lastErr + d.toString()).slice(-2000); });
  proc.on('exit', () => {
    if (llamaProc === proc) { llamaProc = null; llamaPort = 0; }
  });

  await audit('llama-start', path.basename(ggufPath) + ' :' + port + ' ' + (backend || 'cpu'));

  // 真实加载进度：CUDA 加载时显存逐步上升，用「已占用显存 / 模型体积」算进度
  const baseFree = backend === 'cuda' ? await queryVramFreeMB() : null;
  const pushLoad = (progress, usedMB) => {
    const p = Math.max(0, Math.min(1, progress));
    // 进度只增不减，避免 nvidia-smi 读数抖动导致进度条倒退
    if (p >= (llamaState.loadProgress || 0)) llamaState.loadProgress = p;
    llamaState.loadUsedMB = usedMB;
    llamaState.phase = 'load';
    llamaPushProgress();
  };

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    if (llamaProc !== proc) {
      return { ok: false, error: '进程意外退出：' + lastErr.slice(-400) };
    }

    // 显存监控算进度（CUDA 才有意义；CPU 加载几乎瞬时，不做进度）
    if (baseFree !== null && modelMB > 0) {
      const free = await queryVramFreeMB();
      if (free !== null) {
        const used = Math.max(0, baseFree - free);
        pushLoad(used / (modelMB * 0.95), used);
      }
    }

    try {
      const r = await request({ url: base + '/health', method: 'GET', timeout: 2000 });
      if (r.includes('ok')) {
        pushLoad(1, 0);
        return { ok: true, base: base + '/v1', port };
      }
    } catch { /* 还没就绪 */ }
    await llamaSleep(500);
  }

  return { ok: false, error: '模型加载超时：' + lastErr.slice(-400) };
}

/** 扫描模型目录（含额外目录）里的所有模型文件，标注格式 */
async function listLocalModels(extraDirs) {
  const out = [];
  const seenPaths = new Set();
  const mmprojByDir = new Map();  // 目录 -> mmproj 视觉投影文件路径
  // .bin 太宽泛（很多程序数据文件也叫 .bin），单独排除，避免扫进一堆无关文件
  const SKIP_EXT = new Set(['.bin']);

  const walk = async (dir, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(p, depth + 1); continue; }
      const ext = path.extname(e.name).toLowerCase();
      // 视觉投影文件不单列，但记住它的路径，给同目录主模型打「支持视觉」标记
      if (/mmproj|clip|vision|projector/i.test(e.name) && ext === '.gguf') {
        mmprojByDir.set(path.dirname(p), p);
        continue;
      }
      if (!MODEL_EXTS.has(ext) || SKIP_EXT.has(ext)) continue;
      if (seenPaths.has(p)) continue;
      seenPaths.add(p);
      let size = 0;
      try { size = (await fsp.stat(p)).size; } catch { /* ignore */ }
      out.push({
        name: e.name.replace(new RegExp(ext.replace('.', '\\.') + '$', 'i'), ''),
        path: p,
        size,
        format: ext.slice(1),  // gguf / safetensors / onnx / mlx / pt / pth / ckpt / sft
        vision: false,
        mmprojPath: ''
      });
    }
  };

  const dirs = [MODELS_DIR];
  if (Array.isArray(extraDirs)) {
    for (const d of extraDirs) {
      if (d && typeof d === 'string' && dirs.indexOf(d) < 0) dirs.push(d);
    }
  }
  for (const d of dirs) {
    if (d) await walk(d, 0);
  }

  // 同目录有 mmproj 的主模型标记为支持视觉，并记下投影文件路径
  for (const m of out) {
    const mm = mmprojByDir.get(path.dirname(m.path));
    if (mm) { m.vision = true; m.mmprojPath = mm; }
  }

  out.sort((a, b) => b.size - a.size);
  return out;
}

ipcMain.handle('llama-status', async () => ({
  ...llamaState,
  exe: findLlamaServer(LLAMA_DIR(llamaState.backend || 'cpu')) || null,
  running: !!llamaProc,
  port: llamaPort
}));

ipcMain.handle('llama-ensure', async (_e, backend) => {
  const r = await ensureLlamaRuntime(backend || 'cpu');
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

ipcMain.handle('local-models', async (_e, extraDirs) => {
  return listLocalModels(extraDirs);
});

ipcMain.handle('local-llama-start', async (_e, { path: ggufPath, backend, mmproj }) => {
  return startLocalLlama(ggufPath, backend || 'cpu', mmproj || '');
});

ipcMain.handle('local-llama-stop', async () => {
  await stopLocalLlama();
  return { ok: true };
});

/* ================================================================== */
/* 屏幕捕获                                                            */
/* ================================================================== */

/** 抓一次源列表：fullSize=true 用最大显示器分辨率，保证截出来是原始像素 */
async function grabSources(fullSize) {
  const displays = screen.getAllDisplays();

  let w = 360;
  let h = 240;

  if (fullSize) {
    w = Math.max.apply(null, displays.map((d) => Math.round(d.size.width * d.scaleFactor)));
    h = Math.max.apply(null, displays.map((d) => Math.round(d.size.height * d.scaleFactor)));
  }

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: w, height: h },
    fetchWindowIcons: false
  });

  return { displays, sources };
}

function displayFor(source, displays, index) {
  return displays.find((d) => String(d.id) === String(source.display_id)) || displays[index] || null;
}

/** 列出所有屏幕 + 小缩略图，供界面挑 */
ipcMain.handle('list-screens', async () => {
  try {
    const { displays, sources } = await grabSources(false);
    const primaryId = screen.getPrimaryDisplay().id;

    const items = sources.map((s, i) => {
      const d = displayFor(s, displays, i);
      const thumb = s.thumbnail.isEmpty() ? '' : 'data:image/png;base64,' + s.thumbnail.toPNG().toString('base64');

      return {
        id: s.id,
        name: s.name || ('屏幕 ' + (i + 1)),
        width: d ? Math.round(d.size.width * d.scaleFactor) : 0,
        height: d ? Math.round(d.size.height * d.scaleFactor) : 0,
        primary: d ? d.id === primaryId : i === 0,
        scaleFactor: d ? d.scaleFactor : 1,
        bounds: d ? { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height } : null,
        thumb
      };
    });

    return { ok: true, items };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/** 截取指定屏幕，返回原始分辨率的 PNG */
ipcMain.handle('capture-screen', async (_e, payload) => {
  const wantId = payload && payload.id ? String(payload.id) : '';
  const hideSelf = !!(payload && payload.hideSelf);

  let hidden = false;

  try {
    // 需要的话先把自己藏起来，免得截到自己的窗口
    if (hideSelf && mainWin && !mainWin.isDestroyed() && mainWin.isVisible()) {
      mainWin.hide();
      hidden = true;
      await new Promise((r) => setTimeout(r, 380));
    }

    const { sources } = await grabSources(true);
    if (!sources.length) return { ok: false, error: '系统没有返回可截取的屏幕' };

    const src = sources.find((s) => String(s.id) === wantId) || sources[0];
    if (src.thumbnail.isEmpty()) {
      return { ok: false, error: '截取结果是空的，系统可能限制了屏幕访问' };
    }

    const size = src.thumbnail.getSize();
    await audit('capture', (src.name || src.id) + ' ' + size.width + 'x' + size.height);

    return {
      ok: true,
      id: src.id,
      name: src.name || '屏幕',
      width: size.width,
      height: size.height,
      dataUrl: 'data:image/png;base64,' + src.thumbnail.toPNG().toString('base64')
    };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (hidden && mainWin && !mainWin.isDestroyed()) mainWin.show();
  }
});

/* 框选截图：一次只有一个遮罩在收结果 */
let regionResolve = null;
ipcMain.on('region-done', (_e, rect) => {
  if (regionResolve) { const r = regionResolve; regionResolve = null; r(rect); }
});
ipcMain.on('region-cancel', () => {
  if (regionResolve) { const r = regionResolve; regionResolve = null; r(null); }
});

/** 弹一个透明全屏遮罩，让用户拖框选，返回 DIP 坐标矩形；取消返回 null */
function openRegionOverlay(bounds, dataUrl) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      x: bounds.x, y: bounds.y,
      width: bounds.w, height: bounds.h,
      frame: false, transparent: true, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, movable: false,
      fullscreenable: false, hasShadow: false, show: false,
      webPreferences: { nodeIntegration: true, contextIsolation: false }
    });

    win.setAlwaysOnTop(true, 'screen-saver');
    win.setFullScreenable(false);

    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      regionResolve = null;
      if (!win.isDestroyed()) win.close();
      resolve(r);
    };

    regionResolve = finish;
    win.on('closed', () => finish(null));

    win.loadFile(path.join(__dirname, 'renderer', 'region.html'));
    win.webContents.once('did-finish-load', () => {
      win.webContents.executeJavaScript('window.__setBg(' + JSON.stringify(dataUrl) + ');').catch(() => {});
      win.show();
      win.focus();
    });
  });
}

/** 框选截图：在目标屏幕上弹遮罩，用户拖一块区域，按坐标裁剪返回 */
ipcMain.handle('capture-region', async (_e, payload) => {
  const wantId = payload && payload.id ? String(payload.id) : '';
  const hideSelf = !!(payload && payload.hideSelf);
  const b = (payload && payload.bounds) || null;
  const sf = (payload && payload.scaleFactor) || 1;

  let hidden = false;

  try {
    let bx = 0, by = 0, bw = 0, bh = 0;
    if (b && b.w && b.h) {
      bx = b.x; by = b.y; bw = b.w; bh = b.h;
    } else {
      const d = screen.getAllDisplays()[0];
      bx = d.bounds.x; by = d.bounds.y; bw = d.bounds.width; bh = d.bounds.height;
    }
    const physW = Math.round(bw * sf);
    const physH = Math.round(bh * sf);
    if (!physW || !physH) return { ok: false, error: '屏幕尺寸无效' };

    if (hideSelf && mainWin && !mainWin.isDestroyed() && mainWin.isVisible()) {
      mainWin.hide();
      hidden = true;
      await new Promise((r) => setTimeout(r, 380));
    }

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: physW, height: physH },
      fetchWindowIcons: false
    });
    const src = sources.find((s) => String(s.id) === wantId) || sources[0];
    if (!src || src.thumbnail.isEmpty()) {
      return { ok: false, error: '没有截到屏幕' };
    }

    const dataUrl = 'data:image/png;base64,' + src.thumbnail.toPNG().toString('base64');

    const rect = await openRegionOverlay({ x: bx, y: by, w: bw, h: bh }, dataUrl);
    if (!rect) return { ok: false, cancelled: true };

    const cropX = Math.max(0, Math.min(physW - 1, Math.round(rect.x * sf)));
    const cropY = Math.max(0, Math.min(physH - 1, Math.round(rect.y * sf)));
    const cropW = Math.max(1, Math.min(physW - cropX, Math.round(rect.w * sf)));
    const cropH = Math.max(1, Math.min(physH - cropY, Math.round(rect.h * sf)));

    const img = src.thumbnail.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
    await audit('capture-region', (src.name || wantId) + ' ' + cropX + ',' + cropY + ' ' + cropW + 'x' + cropH);

    return {
      ok: true,
      id: wantId,
      name: src.name || '屏幕',
      width: cropW,
      height: cropH,
      dataUrl: 'data:image/png;base64,' + img.toPNG().toString('base64')
    };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (hidden && mainWin && !mainWin.isDestroyed()) mainWin.show();
  }
});

/** 查 Ollama 模型的 capabilities，用来判断它到底能不能看图 */
ipcMain.handle('model-caps', async (_e, payload) => {
  const base = String((payload && payload.base) || '').replace(/\/+$/, '');
  const model = String((payload && payload.model) || '');
  if (!base || !model) return { ok: false, error: '参数不全' };

  try {
    const text = await request({
      url: base + '/api/show',
      method: 'POST',
      body: { model },
      timeout: 10000
    });
    const j = JSON.parse(text);

    // 从 model_info 里读模型自身的上下文长度（键名形如 qwen3.context_length）
    let contextLength = 0;
    const info = j.model_info || {};
    for (const k of Object.keys(info)) {
      if (/\.context_length$/i.test(k) && typeof info[k] === 'number' && info[k] > contextLength) {
        contextLength = info[k];
      }
    }

    return {
      ok: true,
      capabilities: Array.isArray(j.capabilities) ? j.capabilities : [],
      contextLength
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/* ================================================================== */
/* 运行身份                                                            */
/* ================================================================== */

ipcMain.handle('elevation-state', async () => {
  const elevated = await detectElevated();
  return { elevated };
});
