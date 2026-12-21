'use strict';

/* ==================================================================
   AI 工作台 · 渲染进程逻辑
   ================================================================== */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------
   全局状态
   ------------------------------------------------------------------ */

const DEFAULT_CONFIG = {
  services: {
    ollama: 'http://127.0.0.1:11434',
    lmstudio: 'http://127.0.0.1:1234/v1',
    comfyui: 'http://127.0.0.1:8188',
    funasr: 'http://127.0.0.1:10095'
  },
  clouds: [
    { id: 'cloud-1', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', key: '', model: 'deepseek-chat' }
  ],
  modelDirs: [],
  updateUrl: '',
  resumeOnStart: true,
  lastConvId: '',
  lastProvider: '',
  lastModel: '',
  llamaBackend: '',
  showReasoning: true
};

const state = {
  config: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
  services: {},          // key -> {alive, name, port}
  models: [],            // 扫描到的本地模型
  modelFilter: 'all',
  modelKeyword: '',
  cloudModels: {},       // providerId -> [模型名]

  modelCtx: 0,           // 当前模型自身的上下文上限（token），0 = 未知
  localGgufs: [],        // 本地 GGUF 模型列表（name -> path/size）

  chat: {
    provider: 'ollama',
    model: '',
    messages: [],
    temp: 0.7,
    ctx: 0,
    system: '',
    busy: false,
    reqId: 0,
    convId: null,
    convTitle: '',
    attachment: null,
    localBase: '',
    loadedModelPath: '',
    loadingModel: ''
  },

  market: { items: [], selectedId: '', loaded: false },
  downloads: new Map(),
  gpu: { totalMB: 0, gpus: [] },
  paths: {},

  img: { model: '' },
  vid: { model: '', imagePath: '' },
  asr: { path: '' }
};

/* ------------------------------------------------------------------
   小工具
   ------------------------------------------------------------------ */

function toast(msg, isErr) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2800);
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nowStamp() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 去掉 Electron IPC 包的技术前缀，只留人话 */
function cleanErr(msg) {
  return String(msg || '')
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
}

const ERR_FRIENDLY = [
  [/连接被拒绝|ECONNREFUSED/i, '服务没启动', 'Service not running'],
  [/连接超时|ETIMEDOUT|timeout/i, '连接超时', 'Timed out'],
  [/429|rate limit|quota/i, '请求太频繁，等半分钟', 'Too many requests, wait a bit'],
  [/401|invalid.*key|unauthorized/i, 'API Key 不对', 'Bad API key'],
  [/404/i, '接口地址不对', 'Wrong endpoint'],
  [/ENOTFOUND|getaddrinfo/i, '域名解析不了', 'DNS lookup failed'],
  [/image input is not supported|does not support.*image|image.*not supported|no.*mmproj|not.*multimodal|vision.*not/i,
    '这个模型不支持图片输入，换个带视觉能力的模型再发图',
    'This model does not support images. Use a vision model.']
];

function friendlyErr(msg) {
  const raw = cleanErr(msg);
  for (const [re, zh, en] of ERR_FRIENDLY) {
    if (re.test(raw)) return isEn() ? en : zh;
  }
  return raw.slice(0, 80);
}

/* ------------------------------------------------------------------
   视图切换
   ------------------------------------------------------------------ */

const VIEW_TITLES = {
  chat: '对话',
  image: '图像生成',
  video: '视频生成',
  audio: '音视频转写',
  models: '模型库',
  market: '模型市场',
  memory: '记忆与知识库',
  settings: '设置'
};

function switchView(name) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $('#viewTitle').textContent = VIEW_TITLES[name] || name;
  if (name === 'models' && state.models.length === 0) {
    // 首次进入自动扫一次
    scanModels();
  }
  if (name === 'market' && !state.market.loaded) {
    loadRecommendedModels();
  }
  if (name === 'image' || name === 'video') {
    loadComfyModels();
  }
  if (name === 'memory') {
    refreshConversations();
    refreshKnowledge();
  }
  if (name === 'settings') {
    loadPathInfo();
    refreshHfStatus();
  }
}

$$('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

/* ------------------------------------------------------------------
   配置
   ------------------------------------------------------------------ */

async function loadConfig() {
  const saved = await wb.configLoad();
  if (saved && typeof saved === 'object') {
    state.config = Object.assign({}, DEFAULT_CONFIG, saved, {
      services: Object.assign({}, DEFAULT_CONFIG.services, saved.services || {}),
      clouds: Array.isArray(saved.clouds) && saved.clouds.length ? saved.clouds : DEFAULT_CONFIG.clouds,
      modelDirs: Array.isArray(saved.modelDirs) ? saved.modelDirs : []
    });
  }

  // 启动恢复：优先选中上一次用的来源和模型（实际拉取在 buildProviders → refreshChatModels 里完成）
  if (state.config.resumeOnStart && state.config.lastProvider) {
    state.chat.provider = state.config.lastProvider;
    state.chat.model = state.config.lastModel || '';
  }

  renderConfig();
  buildProviders();
}

async function saveConfig() {
  state.config.services.ollama = $('#cfgOllama').value.trim();
  state.config.services.lmstudio = $('#cfgLmstudio').value.trim();
  state.config.services.comfyui = $('#cfgComfy').value.trim();
  state.config.services.funasr = $('#cfgFunasr').value.trim();
  state.config.updateUrl = $('#cfgUpdateUrl').value.trim();
  state.config.resumeOnStart = $('#cfgResumeOnStart').checked;
  state.config.showReasoning = $('#cfgShowReasoning').checked;
  await wb.configSave(state.config);
  $('#saveHint').textContent = '已保存 · ' + nowStamp();
  buildProviders();
  toast('设置已保存');
}

function renderConfig() {
  const s = state.config.services;
  $('#cfgOllama').value = s.ollama;
  $('#cfgLmstudio').value = s.lmstudio;
  $('#cfgComfy').value = s.comfyui;
  $('#cfgFunasr').value = s.funasr;
  $('#cfgUpdateUrl').value = state.config.updateUrl || '';
  $('#cfgResumeOnStart').checked = !!state.config.resumeOnStart;
  $('#cfgShowReasoning').checked = state.config.showReasoning !== false;
  renderCloudList();
  renderConfigDirs();
  renderPrivacy();
}

/** 隐私政策正文（中英文各一份，按当前语言渲染） */
function renderPrivacy() {
  const el = $('#privacyBody');
  if (!el) return;
  if (isEn()) {
    el.innerHTML = `
      <h4>What this app does</h4>
      <p>AI Workbench is a local-first tool. Models, conversations, the knowledge base, and exported files all stay on your own disk. Nothing is uploaded or routed through any server — unless you explicitly configure a cloud endpoint yourself.</p>
      <h4>What gets stored</h4>
      <ul>
        <li>Your settings and conversations are saved locally in your app data folder.</li>
        <li>An audit log records only actions that touch the system (running commands, reading/writing files) when Full Access is on. It stays on your disk and is never sent anywhere.</li>
      </ul>
      <h4>Tokens and services</h4>
      <ul>
        <li>If you enter a HuggingFace Access Token or a cloud API key, it is stored locally and only used to talk to that service. It is never sent to us.</li>
        <li>Model downloads go to HuggingFace (or the mirror you choose) — the same requests your browser would make.</li>
      </ul>
      <h4>Screen capture & tools</h4>
      <ul>
        <li>Screen capture and tool calls (read/write/run) happen only when you trigger them, and only for the model you are talking to. Full-access actions require you to turn on Full Access first.</li>
      </ul>
      <h4>No analytics, no tracking</h4>
      <p>This app has no telemetry, no ads, and no account system of its own. It does not collect or transmit usage data.</p>`;
  } else {
    el.innerHTML = `
      <h4>这个软件做什么</h4>
      <p>AI 工作台是本地优先的工具。模型、对话记录、知识库、导出的文件都放在你自己的硬盘上，不上传、不经过任何服务器——除非你主动配置了云端接口。</p>
      <h4>存了什么</h4>
      <ul>
        <li>你的设置和对话记录，都存在本机的应用数据目录里。</li>
        <li>审计日志只记录「开启完全访问后」碰系统的动作（执行命令、读写文件），也只留在本机，不会外发。</li>
      </ul>
      <h4>Token 与服务</h4>
      <ul>
        <li>你填的 HuggingFace Access Token 或云端 API Key，只存在本地，只用于和那个服务通信，不会发给任何人。</li>
        <li>模型下载走 HuggingFace（或你选的镜像），和你用浏览器去下载是一样的请求。</li>
      </ul>
      <h4>看屏幕与工具调用</h4>
      <ul>
        <li>看屏幕、工具调用（读写文件、执行命令）都只在你主动触发时发生，而且只给你正在对话的那个模型用。涉及电脑的操作需要你先开启「完全访问」。</li>
      </ul>
      <h4>没有埋点，没有追踪</h4>
      <p>这个软件没有任何统计上报、没有广告、也没有自己的账号体系，不收集也不外发使用数据。</p>`;
  }
}

/** 检查更新 */
async function doCheckUpdate() {
  const statusEl = $('#updateStatus');
  const btn = $('#checkUpdate');
  if (!statusEl) return;

  const base = $('#cfgUpdateUrl').value.trim();
  if (!base) {
    statusEl.textContent = isEn() ? 'Fill in an update source URL first.' : '先填一个更新源地址。';
    return;
  }

  if (btn) btn.disabled = true;
  statusEl.textContent = isEn() ? 'Checking…' : '正在检查…';

  const r = await wb.checkUpdate(base);
  if (btn) btn.disabled = false;

  if (!r.ok) {
    statusEl.textContent = (isEn() ? 'Check failed: ' : '检查失败：') + friendlyErr(r.error);
    return;
  }

  if (r.newer) {
    statusEl.innerHTML = isEn()
      ? `New version <b>${esc(r.latest)}</b> available (current ${esc(r.current)}).`
      : `有新版本 <b>${esc(r.latest)}</b>（当前 ${esc(r.current)}）。`;
    if (r.url) statusEl.innerHTML += ' <a href="' + esc(r.url) + '" target="_blank" rel="noreferrer">' + (isEn() ? 'Download' : '下载') + '</a>';
    if (r.notes) statusEl.innerHTML += '<br><span class="hint">' + esc(r.notes.slice(0, 200)) + '</span>';
  } else {
    statusEl.textContent = isEn()
      ? `You are on the latest version (${esc(r.current)}).`
      : `已是最新版本（${esc(r.current)}）。`;
  }
}

function renderCloudList() {
  const box = $('#cloudList');
  box.innerHTML = '';
  state.config.clouds.forEach((c, idx) => {
    const div = document.createElement('div');
    div.className = 'cloud-item';
    div.innerHTML = `
      <div class="row">
        <input type="text" data-i="${idx}" data-f="name" value="${esc(c.name)}" placeholder="服务名称" />
        <button class="btn ghost tiny del" data-del="${idx}">移除</button>
      </div>
      <div class="row" style="margin-top:8px">
        <input type="text" data-i="${idx}" data-f="base" value="${esc(c.base)}" placeholder="接口地址，如 https://api.deepseek.com/v1" />
      </div>
      <div class="row" style="margin-top:8px">
        <input type="password" data-i="${idx}" data-f="key" value="${esc(c.key)}" placeholder="API Key（本地服务可留空）" />
        <input type="text" data-i="${idx}" data-f="model" value="${esc(c.model)}" placeholder="默认模型" style="flex:0 0 120px" />
      </div>`;
    box.appendChild(div);
  });

  box.oninput = (e) => {
    const t = e.target;
    if (t.dataset.i !== undefined) {
      const c = state.config.clouds[+t.dataset.i];
      if (c) c[t.dataset.f] = t.value;
    }
  };
  box.onclick = (e) => {
    if (e.target.dataset.del !== undefined) {
      state.config.clouds.splice(+e.target.dataset.del, 1);
      renderCloudList();
      buildProviders();
    }
  };
}

function renderConfigDirs() {
  const box = $('#cfgDirs');
  box.innerHTML = '';
  if (!state.config.modelDirs.length) {
    box.innerHTML = '<p class="note">还没添加目录</p>';
    return;
  }
  state.config.modelDirs.forEach((d, i) => {
    const div = document.createElement('div');
    div.className = 'row';
    div.style.marginBottom = '8px';
    div.innerHTML = `<input type="text" value="${esc(d)}" readonly />
      <button class="btn ghost tiny" data-rm="${i}">×</button>`;
    box.appendChild(div);
  });
  box.onclick = (e) => {
    if (e.target.dataset.rm !== undefined) {
      state.config.modelDirs.splice(+e.target.dataset.rm, 1);
      renderConfigDirs();
      renderModelDirs();
    }
  };
}

/* ------------------------------------------------------------------
   服务探测
   ------------------------------------------------------------------ */

async function probeServices() {
  const list = await wb.probeServices();
  state.services = {};
  list.forEach((s) => (state.services[s.key] = s));

  $$('.svc').forEach((el) => {
    const s = state.services[el.dataset.key];
    el.classList.toggle('on', !!(s && s.alive));
    el.title = s && s.alive
      ? `${s.name} 已连接 · 端口 ${s.port}`
      : `${s ? s.name : ''} 未启动 · 可用命令：${s ? s.hint : ''}`;
  });

  return list;
}

/* ------------------------------------------------------------------
   Provider 构建（对话模型来源）
   ------------------------------------------------------------------ */

function buildProviders() {
  const sel = $('#chatProvider');
  const prev = sel.value;

  const opts = [
    { id: 'ollama', label: 'Ollama（本地）', kind: 'ollama', base: state.config.services.ollama },
    { id: 'lmstudio', label: 'LM Studio（本地）', kind: 'openai', base: state.config.services.lmstudio },
    { id: 'local', label: '本地模型（内置推理）', kind: 'local', base: '' }
  ];

  state.config.clouds.forEach((c) => {
    if (!c.base) return;
    opts.push({
      id: c.id || ('cloud-' + c.name),
      label: c.name + '（云端）',
      kind: 'openai',
      base: c.base.replace(/\/+$/, ''),
      key: c.key
    });
  });

  state.providers = opts;

  sel.innerHTML = opts.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');

  // 启动恢复优先选上次的来源；否则沿用当前选择，被删了就回退到第一个
  const prefer = (state.config.resumeOnStart && state.config.lastProvider) ? state.config.lastProvider : prev;
  const stillThere = opts.some((o) => o.id === prefer);
  sel.value = stillThere ? prefer : opts[0].id;
  state.chat.provider = sel.value;

  refreshChatModels();
}

function currentProvider() {
  return (state.providers || []).find((p) => p.id === state.chat.provider) || null;
}

/** 上下文提示文案：谁在限制上下文，说清楚 */
function ctxInfoText() {
  const el = $('#chatCtx');
  const manual = el ? (parseInt(el.value, 10) || 0) : 0;

  if (manual > 0) {
    return isEn()
      ? `Sending with your cap: ${manual.toLocaleString()} tokens`
      : `按你设定的 ${manual.toLocaleString()} token 发送`;
  }

  if (state.modelCtx > 0) {
    return isEn()
      ? `No cap from the app — using the model's own ${state.modelCtx.toLocaleString()} tokens`
      : `不设上限，按模型自身的 ${state.modelCtx.toLocaleString()} token 发送`;
  }

  return isEn()
    ? 'Full history is sent; the model decides the limit.'
    : '历史会全部发送，上限由模型自己决定。';
}

function renderCtxInfo() {
  const el = $('#ctxInfo');
  if (el) el.textContent = ctxInfoText();
}

/** 查一下当前模型的上下文上限，让界面说得明白 */
async function refreshCtxInfo() {
  state.modelCtx = 0;
  renderCtxInfo();

  const p = currentProvider();
  const model = $('#chatModel').value;
  if (!p || !model) return;

  if (p.kind !== 'ollama') {
    const el = $('#ctxInfo');
    if (el) {
      el.textContent = isEn()
        ? 'Online providers apply their own limits.'
        : '在线接口的上限由服务方决定。';
    }
    return;
  }

  try {
    const r = await wb.modelCaps({ base: p.base, model });
    if (r && r.ok && r.contextLength > 0) state.modelCtx = r.contextLength;
  } catch { /* 查不到就按未知处理 */ }

  renderCtxInfo();
}

async function refreshChatModels() {
  const p = currentProvider();
  const sel = $('#chatModel');
  if (!p) {
    sel.innerHTML = '<option value="">无可用来源</option>';
    return;
  }

  sel.innerHTML = '<option value="">加载中…</option>';
  const hint = $('#chatHint');
  hint.textContent = '';

  try {
    let models = [];

    if (p.kind === 'local') {
      const r = await wb.localModels(state.config.modelDirs || []);
      state.localGgufs = Array.isArray(r) ? r : [];
      if (!state.localGgufs.length) {
        sel.innerHTML = '<option value="">你选的文件夹里还没有模型</option>';
        hint.textContent = isEn()
          ? 'Add a model folder in Settings, or download one from the Market.'
          : '在设置里添加模型文件夹，或去「模型市场」下载一个';
        return;
      }

      // GGUF 可选；其他格式列出但标注暂不支持运行；带视觉投影的标「视觉」
      sel.innerHTML = state.localGgufs.map((m) => {
        const fmt = (m.format || 'gguf').toUpperCase();
        const ok = (m.format || 'gguf') === 'gguf';
        const vision = m.vision ? (isEn() ? ' · Vision' : ' · 视觉') : '';
        return ok
          ? `<option value="${esc(m.name)}">${esc(m.name)} · ${fmt}${vision}</option>`
          : `<option value="${esc(m.name)}" disabled>${esc(m.name)} · ${fmt}（暂不支持）</option>`;
      }).join('');

      const lastOk = state.localGgufs.find((m) => m.name === state.chat.model && (m.format || 'gguf') === 'gguf');
      if (lastOk) sel.value = lastOk.name;
      state.chat.model = sel.value;
      refreshCtxInfo();
      return;
    } else if (p.kind === 'ollama') {
      const r = await wb.httpJson({ url: p.base.replace(/\/+$/, '') + '/api/tags' });
      if (!r.ok) throw new Error(r.error || '请求失败');
      models = ((r.data && r.data.models) || []).map((m) => m.name);
    } else {
      const headers = {};
      if (p.key) headers['Authorization'] = 'Bearer ' + p.key;
      const r = await wb.httpJson({ url: p.base.replace(/\/+$/, '') + '/models', headers });
      if (!r.ok) throw new Error(r.error || '请求失败');
      const arr = (r.data && r.data.data) || (r.data && r.data.models) || [];
      models = arr.map((m) => m.id || m.name).filter(Boolean);
    }

    if (!models.length) {
      sel.innerHTML = '<option value="">没有可用模型</option>';
      hint.textContent = p.kind === 'ollama' ? '先用 ollama pull 拉一个模型' : '这个服务里还没有模型';
      return;
    }

    sel.innerHTML = models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
    // 恢复或沿用上次选择
    if (state.chat.model && models.includes(state.chat.model)) {
      sel.value = state.chat.model;
    }
    state.chat.model = sel.value;
    refreshCtxInfo();
  } catch (e) {
    const reason = friendlyErr(e.message);
    sel.innerHTML = '<option value="">未连接</option>';
    hint.textContent = `${p.label.replace('（本地）', '').replace('（云端）', '')} · ${reason}`;
  }
}

/** 选了一个本地 GGUF，启动内置推理引擎加载它 */
function showLoadbar(text) {
  const bar = $('#modelLoadbar');
  if (bar) bar.style.display = 'flex';
  const fill = $('#modelLoadFill');
  if (fill) fill.style.width = '0%';
  const t = $('#modelLoadText');
  if (t) t.textContent = text || (isEn() ? 'Loading model…' : '正在加载模型…');
}

function setLoadbarProgress(pct, text) {
  const fill = $('#modelLoadFill');
  if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
  if (text) {
    const t = $('#modelLoadText');
    if (t) t.textContent = text;
  }
}

function hideLoadbar() {
  const bar = $('#modelLoadbar');
  if (bar) bar.style.display = 'none';
}

async function bootLocalModel(modelName) {
  const item = state.localGgufs.find((m) => m.name === modelName);
  if (!item) return;

  // 同一个模型已经加载好了，直接复用，不重新加载（解决切换慢）
  if (item.path === state.chat.loadedModelPath && state.chat.localBase) {
    return;
  }

  const hint = $('#chatHint');
  // 后端：配置里明确指定就听配置的；否则检测到 N 卡就用 CUDA，没有就 CPU
  const hasNvidia = (state.gpu.gpus || []).some((g) => /nvidia/i.test(String(g && g.name)));
  const backend = state.config.llamaBackend || (hasNvidia ? 'cuda' : 'cpu');
  hint.textContent = '';
  showLoadbar(isEn() ? 'Loading model…' : '正在加载模型…');
  $('#chatSend').disabled = true;

  // 记录正在加载的模型，用于切换时判断（主进程会先停旧的再起新的）
  state.chat.loadingModel = item.path;
  const r = await wb.localLlamaStart({ path: item.path, backend, mmproj: item.mmprojPath || '' });
  $('#chatSend').disabled = state.chat.busy;

  // 如果加载期间用户又切到别的模型，这次结果作废
  if (state.chat.loadingModel !== item.path) {
    return;
  }
  state.chat.loadingModel = '';

  if (!r.ok) {
    hideLoadbar();
    state.chat.localBase = '';
    state.chat.loadedModelPath = '';
    hint.textContent = (isEn() ? 'Load failed: ' : '加载失败：') + friendlyErr(r.error);
    toast(isEn() ? 'Failed to load local model' : '本地模型加载失败', true);
    return;
  }

  state.chat.localBase = r.base;
  state.chat.loadedModelPath = item.path;
  hideLoadbar();
  toast(isEn() ? 'Model loaded' : '已加载 ' + modelName);
}

/* ------------------------------------------------------------------
   对话
   ------------------------------------------------------------------ */

/* ---- 对话附件 ---- */

async function pickAttachment() {
  const files = await wb.pickFiles();
  if (!files.length) return;
  await loadAttachment(files[0]);
}

async function loadAttachment(filePath) {
  try {
    const a = await wb.readAttachment(filePath);

    if (a.kind === 'unsupported') return toast(a.error, true);

    state.chat.attachment = a;
    renderAttachment();

    if (a.kind === 'image') {
      toast('图片已附加，需要模型支持视觉（Qwen2.5-VL、llava 这类）');
    }
  } catch (e) {
    toast('读取失败：' + friendlyErr(e.message), true);
  }
}

function renderAttachment() {
  const a = state.chat.attachment;
  const bar = $('#attachBar');
  if (!bar) return;

  if (!a) {
    bar.style.display = 'none';
    $('#attachPreview').innerHTML = '';
    return;
  }

  bar.style.display = 'flex';
  const truncNote = a.truncated ? (isEn() ? ' · truncated to 20k' : ' · 已截到 2 万字') : '';
  $('#attachName').textContent = a.name + ' · ' + fmtSizeStr(a.size) + truncNote;

  $('#attachPreview').innerHTML = a.kind === 'image'
    ? `<img src="${esc(a.dataUrl)}" alt="预览" />`
    : `<span class="hint">${esc(String(a.text).slice(0, 50).replace(/\s+/g, ' '))}…</span>`;
}

function clearAttachment() {
  state.chat.attachment = null;
  renderAttachment();
}

/* ---- 看屏幕 ---- */

const SCREEN_STATE = { lastId: '', busy: false };

async function openScreenPop() {
  const pop = $('#screenPop');
  if (!pop) return;
  pop.style.display = 'block';
  await refreshScreens();
}

async function refreshScreens() {
  const grid = $('#screenGrid');
  if (!grid) return;
  grid.innerHTML = '<p class="hint"><span class="spin"></span> 正在读取屏幕…</p>';

  const r = await wb.listScreens();
  if (!r.ok) {
    grid.innerHTML = '<p class="hint">读不到屏幕：' + esc(friendlyErr(r.error)) + '</p>';
    return;
  }
  if (!r.items.length) {
    grid.innerHTML = '<p class="hint">没有检测到屏幕</p>';
    return;
  }

  grid.innerHTML = '';

  r.items.forEach((it) => {
    const el = document.createElement('div');
    el.className = 'screen-item';
    el.innerHTML = (it.thumb ? '<img src="' + esc(it.thumb) + '" alt="" />' : '<div class="no-thumb">无缩略图</div>')
      + '<span>' + esc(it.name) + (it.width ? ' · ' + it.width + '×' + it.height : '') + '</span>'
      + '<div class="screen-actions">'
      + '<button class="btn tiny" data-act="full">' + (isEn() ? 'Full' : '整屏') + '</button>'
      + '<button class="btn tiny" data-act="region">' + (isEn() ? 'Region' : '框选') + '</button>'
      + '</div>';

    el.addEventListener('click', (ev) => {
      const act = ev.target && ev.target.getAttribute ? ev.target.getAttribute('data-act') : '';
      if (act === 'region') { captureRegionFromScreen(it); return; }
      captureFromScreen(it.id, el);
    });
    grid.appendChild(el);
  });
}

async function captureFromScreen(id, el) {
  if (SCREEN_STATE.busy) return;
  SCREEN_STATE.busy = true;
  if (el) el.classList.add('busy');

  try {
    const r = await wb.captureScreen({
      id,
      hideSelf: $('#screenHideSelf') ? $('#screenHideSelf').checked : false
    });

    if (!r.ok) {
      toast('截取失败：' + friendlyErr(r.error), true);
      return;
    }

    applyCapture(r);
    $('#screenPop').style.display = 'none';
    toast('已截取 ' + r.width + '×' + r.height + '，提问时模型会看到它');

    checkVisionModel();
  } finally {
    SCREEN_STATE.busy = false;
    if (el) el.classList.remove('busy');
  }
}

async function captureRegionFromScreen(it) {
  if (SCREEN_STATE.busy) return;
  SCREEN_STATE.busy = true;
  try {
    const r = await wb.captureRegion({
      id: it.id,
      bounds: it.bounds || null,
      scaleFactor: it.scaleFactor || 1,
      hideSelf: $('#screenHideSelf') ? $('#screenHideSelf').checked : false
    });

    if (!r.ok) {
      if (r.cancelled) { /* 用户取消了，不打扰 */ }
      else toast('截取失败：' + friendlyErr(r.error), true);
      return;
    }

    applyCapture(r);
    $('#screenPop').style.display = 'none';
    toast(isEn()
      ? 'Captured ' + r.width + '×' + r.height + ' — the model will see it'
      : '已框选 ' + r.width + '×' + r.height + '，提问时模型会看到它');
    checkVisionModel();
  } finally {
    SCREEN_STATE.busy = false;
  }
}

function applyCapture(r) {
  const b64 = String(r.dataUrl || '').split(',')[1] || '';

  state.chat.attachment = {
    kind: 'image',
    name: '屏幕 ' + r.width + '×' + r.height + '.png',
    size: Math.round((b64.length * 3) / 4),
    base64: b64,
    dataUrl: r.dataUrl,
    truncated: false
  };

  SCREEN_STATE.lastId = r.id || SCREEN_STATE.lastId;
  renderAttachment();
}

/** 这个模型到底能不能看图：直接问 Ollama 的 capabilities */
async function checkVisionModel() {
  const p = currentProvider();
  if (!p || p.kind !== 'ollama') return;

  const model = $('#chatModel').value;
  if (!model) return;

  const r = await wb.modelCaps({ base: p.base, model });
  if (!r.ok) return;
  if (!r.capabilities.length) return;  // 老版本 Ollama 不返回 capabilities，不判断

  if (!r.capabilities.includes('vision')) {
    toast(
      isEn()
        ? 'This model has no "vision" capability — it cannot see the screenshot. Use qwen2.5-vl / minicpm-v / llava.'
        : '这个模型看不了图（没有 vision 能力）。换 qwen2.5-vl、minicpm-v、llava 这类视觉模型',
      true
    );
  }
}

/** 发送前自动补一张当前屏幕 */
async function autoCaptureForSend() {
  const auto = $('#screenAuto');
  if (!auto || !auto.checked) return;
  if (state.chat.attachment) return;   // 已经手动附了，不覆盖

  const r = await wb.captureScreen({
    id: SCREEN_STATE.lastId,
    hideSelf: $('#screenHideSelf') ? $('#screenHideSelf').checked : false
  });
  if (r.ok) applyCapture(r);
}

function appendMessage(role, text) {
  const scroll = $('#chatScroll');
  const empty = $('#chatEmpty');
  if (empty) empty.remove();

  const div = document.createElement('div');
  div.className = 'msg ' + role;
  div.innerHTML = `<div class="msg-role">${role === 'user' ? '我' : '模型'}</div>
                   <div class="msg-body">${esc(text)}</div>`;
  scroll.appendChild(div);
  scroll.scrollTop = scroll.scrollHeight;
  return div.querySelector('.msg-body');
}

let currentReqId = null;
let currentBodyEl = null;

/** 切换发送/停止按钮状态 */
function setChatBusy(busy) {
  state.chat.busy = busy;
  const btn = $('#chatSend');
  if (busy) {
    btn.textContent = isEn() ? 'Stop' : '停止';
    btn.classList.add('stop');
    btn.disabled = false;
  } else {
    btn.textContent = isEn() ? 'Send' : '发送';
    btn.classList.remove('stop');
    btn.disabled = false;
  }
}

/** 中断当前生成 */
function stopChat() {
  if (!state.chat.busy) return;
  if (currentReqId) wb.chatAbort(currentReqId);
  state.chat.reqId++;  // 让所有流式回调失效
  currentReqId = null;
  setChatBusy(false);

  if (currentBodyEl) {
    const t = currentBodyEl.textContent.trim();
    currentBodyEl.textContent = t ? t + '\n\n（已停止）' : '（已停止）';
    const msg = currentBodyEl.closest('.msg');
    if (msg) msg.classList.remove('error');
    currentBodyEl = null;
  }
}

async function sendChat() {
  if (state.chat.busy) return;

  const input = $('#chatInput');
  const text = input.value.trim();
  if (!text) return;

  const p = currentProvider();
  if (!p) return toast('没有可用的模型来源', true);

  const model = $('#chatModel').value;
  if (!model) return toast('先选一个模型', true);

  state.chat.model = model;
  state.chat.temp = parseFloat($('#chatTemp').value);
  state.chat.ctx = parseInt($('#chatCtx').value, 10) || 0;   // 0 = 不设上限
  state.chat.system = $('#chatSystem').value;

  // 开了「每次提问自动附带屏幕」就先补一张
  await autoCaptureForSend();

  const att = state.chat.attachment;
  // 本地模型发图片前，检查该模型是否支持视觉，不支持就直接拦住
  if (att && att.kind === 'image' && p.kind === 'local') {
    const localItem = state.localGgufs.find((m) => m.name === model);
    if (localItem && !localItem.vision) {
      toast(isEn()
        ? 'This model cannot see images. Pick one with a "Vision" tag.'
        : '这个模型不支持看图，换一个带「视觉」标记的模型再发', true);
      return;
    }
  }

  input.value = '';
  autoGrow(input);

  const shownText = att ? `【附件：${att.name}】\n\n${text}` : text;

  appendMessage('user', shownText);
  state.chat.messages.push({ role: 'user', content: text });
  saveCurrentConversation();

  const bodyEl = appendMessage('assistant', '');
  bodyEl.innerHTML = '<span class="spin"></span>';
  currentBodyEl = bodyEl;

  setChatBusy(true);

  // ---- 取用记忆：先翻知识库，再翻历史对话 ----
  let memBlock = '';

  if ($('#chatUseKb').checked) {
    try {
      const hits = await wb.kbSearch({ query: text, topK: 4 });
      if (hits.length) {
        memBlock += '\n\n【知识库片段】\n' + hits
          .map((h, i) => `(${i + 1}) ${h.docName} 第 ${h.index + 1} 段：${h.text.slice(0, 500)}`)
          .join('\n');
      }
    } catch { /* 检索失败不影响对话 */ }
  }

  if ($('#chatUseRecall').checked) {
    try {
      const hits = await wb.convRecall({ query: text, limit: 8 });
      const other = hits.filter((h) => h.convId !== state.chat.convId).slice(0, 3);
      if (other.length) {
        memBlock += '\n\n【历史对话片段】\n' + other
          .map((h) => `[${h.convTitle}] ${h.role === 'user' ? '用户' : '助手'}：${h.content.slice(0, 250)}`)
          .join('\n');
      }
    } catch { /* ignore */ }
  }

  // 不裁剪：整段历史原样发给模型，长度上限交给模型自己
  const history = state.chat.messages;
  const msgs = [];

  const sysParts = [];
  if (state.chat.system.trim()) sysParts.push(state.chat.system.trim());
  if (memBlock) {
    sysParts.push('下面是从本地记忆里检索到的资料。和问题相关就引用，不相关就忽略，不要硬凑：' + memBlock);
  }
  if (sysParts.length) msgs.push({ role: 'system', content: sysParts.join('\n\n') });
  msgs.push(...history);

  // ---- 附件注入：文本拼进消息，图片交给支持视觉的模型 ----
  if (att) {
    const lastIdx = msgs.length - 1;
    const last = msgs[lastIdx];

    if (last && last.role === 'user') {
      if (att.kind === 'text') {
        msgs[lastIdx] = Object.assign({}, last, {
          content: `【附件：${att.name}】\n\`\`\`\n${att.text}\n\`\`\`\n\n${last.content}`
        });
      } else if (att.kind === 'image') {
        if ($('#chatProvider').value === 'ollama') {
          // Ollama：images 放纯 base64
          msgs[lastIdx] = Object.assign({}, last, { images: [att.base64] });
        } else {
          // OpenAI 兼容：content 改成多模态数组
          msgs[lastIdx] = Object.assign({}, last, {
            content: [
              { type: 'text', text: last.content || '看看这张图' },
              { type: 'image_url', image_url: { url: att.dataUrl } }
            ]
          });
        }
      }
    }
    clearAttachment();
  }

  const reqId = 'r' + Date.now() + '_' + (++state.chat.reqId);
  currentReqId = reqId;

  const isOllama = p.kind === 'ollama';
  const isLocal = p.kind === 'local';

  let url;
  if (isLocal) {
    if (!state.chat.localBase) {
      return toast(isEn() ? 'The local model is still loading.' : '本地模型还没加载好，稍等再发', true);
    }
    url = state.chat.localBase.replace(/\/+$/, '') + '/chat/completions';
  } else if (isOllama) {
    url = p.base.replace(/\/+$/, '') + '/api/chat';
  } else {
    url = p.base.replace(/\/+$/, '') + '/chat/completions';
  }

  const headers = {};
  if (!isOllama && p.key) headers['Authorization'] = 'Bearer ' + p.key;

  // 推理参数
  const stopArr = $('#chatStop').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const repeat = parseFloat($('#chatRepeat').value) || 1.1;
  const topP = parseFloat($('#chatTopP').value) || 0.9;
  const keepAliveRaw = $('#chatKeepAlive').value;

  let body;
  let ollamaOpts = null;

  if (isOllama) {
    ollamaOpts = {
      temperature: state.chat.temp,
      top_p: topP,
      repeat_penalty: repeat
    };
    if (stopArr.length) ollamaOpts.stop = stopArr;

    // 上下文上限：用户填了就用用户的，没填就用模型自身上限；都不知道就不传
    const ctxLimit = state.chat.ctx > 0 ? state.chat.ctx : (state.modelCtx || 0);
    if (ctxLimit > 0) ollamaOpts.num_ctx = ctxLimit;

    body = {
      model,
      messages: msgs,
      stream: true,
      options: ollamaOpts,
      // 控制模型在显存里待多久：-1 永久、0 立刻释放、"5m" 这类时间字符串
      keep_alive: keepAliveRaw === '-1' ? -1 : (keepAliveRaw === '0' ? 0 : keepAliveRaw)
    };
  } else {
    body = {
      model,
      messages: msgs,
      stream: true,
      temperature: state.chat.temp,
      top_p: topP,
      // OpenAI 接口没有 repeat_penalty，用 frequency_penalty 近似
      frequency_penalty: Math.max(0, Math.min(2, (repeat - 1) * 0.5))
    };
    if (stopArr.length) body.stop = stopArr;
  }

  // ---- 工具调用分支：模型可以读文件/写文件/执行命令/列目录/检索知识库 ----
  if ($('#chatTools') && $('#chatTools').checked) {
    const offStep = wb.onChatToolsStep((id, payload) => {
      if (id !== currentReqId) return;
      bodyEl.innerHTML = '<span class="tool-note">🔧 ' + esc(payload.name) + ' ' + esc(JSON.stringify(payload.args || {})) + '</span>';
      $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
    });

    const offFinal = wb.onChatToolsFinal((id, payload) => {
      if (id !== currentReqId) return;
      offStep(); offFinal(); offErr();
      if (payload && payload.loopExhausted) {
        bodyEl.closest('.msg').classList.add('error');
        bodyEl.textContent = '工具调用轮数过多，已停止。';
        finishChat(bodyEl, '', true);
      } else {
        const txt = payload && payload.text ? payload.text : '';
        bodyEl.textContent = txt;
        finishChat(bodyEl, txt, false);
      }
    });

    const offErr = wb.onChatToolsError((id, msg) => {
      if (id !== currentReqId) return;
      offStep(); offFinal(); offErr();
      bodyEl.closest('.msg').classList.add('error');
      bodyEl.textContent = '请求失败：' + friendlyErr(msg);
      finishChat(bodyEl, '', true);
    });

    wb.chatToolsStream(reqId, {
      kind: isOllama ? 'ollama' : 'openai',
      url,
      headers,
      model,
      messages: msgs,
      options: ollamaOpts,
      temperature: state.chat.temp,
      topP,
      maxRounds: 6
    });
    return;
  }

  let buffer = '';
  let acc = '';
  let reasoningAcc = '';

  const onChunk = (id, chunk) => {
    if (id !== currentReqId) return;
    buffer += chunk;

    if (isOllama) {
      // NDJSON：按行切
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          const msg = obj.message || {};
          const piece = msg.content || '';
          const think = msg.thinking || msg.reasoning || '';
          if (think) reasoningAcc += think;
          if (piece) {
            acc += piece;
            renderAssistantBody(bodyEl, reasoningAcc, acc);
            $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
          }
        } catch { /* 半截行，忽略 */ }
      }
    } else {
      // SSE：按 \n\n 分事件
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of raw.split('\n')) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue;
          const payload = t.slice(5).trim();
          if (payload === '[DONE]') continue;
          try {
            const obj = JSON.parse(payload);
            const delta = obj.choices && obj.choices[0] && (obj.choices[0].delta || {});
            const piece = delta.content || '';
            const think = delta.reasoning_content || delta.reasoning || '';
            if (think) reasoningAcc += think;
            if (piece) {
              acc += piece;
              renderAssistantBody(bodyEl, reasoningAcc, acc);
              $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight;
            }
          } catch { /* ignore */ }
        }
      }
    }
  };

  const offChunk = wb.onChatChunk(onChunk);

  const offDone = wb.onChatDone((id) => {
    if (id !== currentReqId) return;
    offChunk(); offDone(); offErr();
    finishChat(bodyEl, acc, false, reasoningAcc);
  });

  const offErr = wb.onChatError((id, msg) => {
    if (id !== currentReqId) return;
    offChunk(); offDone(); offErr();
    bodyEl.closest('.msg').classList.add('error');
    bodyEl.textContent = '请求失败：' + friendlyErr(msg);
    finishChat(bodyEl, acc, true, reasoningAcc);
  });

  wb.chatStream(reqId, { url, method: 'POST', headers, body });
}

/** 渲染助手消息：思考过程（可折叠）+ 最终回答 */
function renderAssistantBody(bodyEl, reasoning, content) {
  const show = state.config.showReasoning !== false;
  let html = '';
  if (reasoning && show) {
    html += `<details class="reasoning" open><summary>${isEn() ? 'Thinking' : '思考过程'}</summary><div class="reasoning-body">${esc(reasoning)}</div></details>`;
  }
  if (content) {
    html += `<div class="answer-body">${esc(content)}</div>`;
  } else if (!reasoning) {
    html += '<span class="spin"></span>';
  }
  bodyEl.innerHTML = html;
}

function finishChat(bodyEl, acc, failed, reasoningAcc) {
  setChatBusy(false);
  currentBodyEl = null;
  currentReqId = null;

  if (!failed && acc) {
    state.chat.messages.push({ role: 'assistant', content: acc, reasoning: reasoningAcc || '' });
  }
  if (!failed && !acc) {
    bodyEl.textContent = '（模型没有返回内容，可能是模型没加载好，或者该服务不支持流式）';
  }
  if (failed && acc) {
    state.chat.messages.push({ role: 'assistant', content: acc, reasoning: reasoningAcc || '' });
  }

  // 每轮结束就落盘，关掉程序也不丢
  saveCurrentConversation();
}

function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

/* ------------------------------------------------------------------
   ComfyUI 通用
   ------------------------------------------------------------------ */

function comfyBase() {
  return (state.config.services.comfyui || 'http://127.0.0.1:8188').replace(/\/+$/, '');
}

/** 把生成结果拉到导出目录 */
async function saveResult(url, name, btn) {
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '保存中'; }

  try {
    const p = await wb.saveToExports({ url, name: name || 'result' });
    toast('已存到：' + p);
    if (btn) btn.textContent = '已存';
  } catch (e) {
    toast('保存失败：' + friendlyErr(e.message), true);
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

function makeClientId() {
  return 'wb-' + Math.random().toString(36).slice(2, 10);
}

async function loadComfyModels() {
  const base = comfyBase();
  const r = await wb.comfyModels({ base });

  if (!r.ok) {
    $('#imgModel').innerHTML = `<option value="">未连接 ComfyUI</option>`;
    $('#vidModel').innerHTML = `<option value="">未连接 ComfyUI</option>`;
    return;
  }

  const ckpts = r.checkpoints || [];
  const imgSel = $('#imgModel');
  if (ckpts.length) {
    imgSel.innerHTML = ckpts.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    if (state.img.model && ckpts.includes(state.img.model)) imgSel.value = state.img.model;
    state.img.model = imgSel.value;
  } else {
    imgSel.innerHTML = '<option value="">没找到 checkpoint</option>';
  }

  const unets = r.unets || [];
  const vidSel = $('#vidModel');
  if (unets.length) {
    vidSel.innerHTML = unets.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join('');
    const wan = unets.find((u) => /wan/i.test(u));
    if (wan) vidSel.value = wan;
    if (state.vid.model && unets.includes(state.vid.model)) vidSel.value = state.vid.model;
    state.vid.model = vidSel.value;
  } else {
    vidSel.innerHTML = '<option value="">没找到 UNET 模型</option>';
  }
}

async function waitComfy(promptId, onTick) {
  const base = comfyBase();
  const deadline = Date.now() + 30 * 60 * 1000; // 30 分钟上限

  while (Date.now() < deadline) {
    await sleep(1200);
    const r = await wb.comfyHistory({ base, promptId });
    if (r.error) throw new Error('ComfyUI 执行出错：' + r.error);
    if (r.done) return r;
    if (onTick) onTick();
  }
  throw new Error('等待超时（30 分钟）');
}

/* ------------------------------------------------------------------
   图像生成
   ------------------------------------------------------------------ */

function buildImageWorkflow(o) {
  return {
    3: {
      class_type: 'KSampler',
      inputs: {
        seed: o.seed, steps: o.steps, cfg: o.cfg,
        sampler_name: 'euler', scheduler: 'normal', denoise: 1,
        model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0]
      }
    },
    4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: o.ckpt } },
    5: { class_type: 'EmptyLatentImage', inputs: { width: o.width, height: o.height, batch_size: 1 } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: o.positive, clip: ['4', 1] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: o.negative, clip: ['4', 1] } },
    8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    9: { class_type: 'SaveImage', inputs: { filename_prefix: 'AIWorkbench', images: ['8', 0] } }
  };
}

async function generateImage() {
  const btn = $('#imgGenerate');
  const note = $('#imgNote');
  const prompt = $('#imgPrompt').value.trim();
  const model = $('#imgModel').value;

  if (!prompt) return toast('先写提示词', true);
  if (!model) return toast('没有可用的图像模型，先连 ComfyUI', true);

  const seedRaw = parseInt($('#imgSeed').value, 10);
  const seed = Number.isFinite(seedRaw) && seedRaw >= 0
    ? seedRaw
    : Math.floor(Math.random() * 1e15);

  const wf = buildImageWorkflow({
    ckpt: model,
    positive: prompt,
    negative: $('#imgNegative').value.trim(),
    width: parseInt($('#imgWidth').value, 10) || 512,
    height: parseInt($('#imgHeight').value, 10) || 512,
    steps: parseInt($('#imgSteps').value, 10) || 20,
    cfg: parseFloat($('#imgCfg').value) || 7,
    seed
  });

  btn.disabled = true;
  const t0 = Date.now();
  note.innerHTML = '<span class="spin"></span> 提交工作流…';

  try {
    const base = comfyBase();
    const promptId = await wb.comfySubmit({ base, workflow: wf, clientId: makeClientId() });

    note.innerHTML = '<span class="spin"></span> 生成中…';
    const res = await waitComfy(promptId, () => {
      const s = Math.round((Date.now() - t0) / 1000);
      note.innerHTML = `<span class="spin"></span> 生成中… ${s}s`;
    });

    const imgs = (res.items || []).filter((i) => i.type === 'image');
    if (!imgs.length) throw new Error('没有产出图片');

    const grid = $('#imgResults');
    if (grid.querySelector('.empty')) grid.innerHTML = '';
    const cost = ((Date.now() - t0) / 1000).toFixed(1);

    imgs.forEach((it) => {
      const card = document.createElement('div');
      card.className = 'result-item';
      card.innerHTML = `
        <img src="${esc(it.url)}" alt="生成结果" />
        <div class="meta">
          <span>seed ${seed} · ${cost}s</span>
          <span class="mini-actions">
            <button class="act-save">保存</button>
            <button class="act-open">打开</button>
          </span>
        </div>`;
      card.querySelector('img').addEventListener('click', () => window.open(it.url));
      card.querySelector('.act-open').addEventListener('click', () => window.open(it.url));
      card.querySelector('.act-save').addEventListener('click', (e) =>
        saveResult(it.url, it.filename || 'image.png', e.target)
      );
      grid.prepend(card);
    });

    note.textContent = `完成，用时 ${cost} 秒`;
    toast('图像生成完成');
  } catch (e) {
    note.textContent = '失败：' + e.message;
    toast('生成失败：' + e.message.slice(0, 60), true);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------
   视频生成
   ------------------------------------------------------------------ */

function buildVideoWorkflow(o) {
  const base = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: o.unet, weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: o.clip, type: 'wan' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: o.vae } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: o.positive, clip: ['2', 0] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: o.negative, clip: ['2', 0] } },
    6: { class_type: 'ModelSamplingSD3', inputs: { shift: 8.0, model: ['1', 0] } },
    7: {
      class_type: 'EmptyHunyuanLatentVideo',
      inputs: { width: o.width, height: o.height, length: o.frames, batch_size: 1 }
    },
    8: {
      class_type: 'KSampler',
      inputs: {
        seed: o.seed, steps: o.steps, cfg: o.cfg,
        sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1,
        model: ['6', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['7', 0]
      }
    },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    10: {
      class_type: 'SaveWEBM',
      inputs: { filename_prefix: 'AIWorkbench', codec: 'vp9', fps: 16, crf: 32, images: ['9', 0] }
    }
  };

  // 图生视频：用 LoadImage + WanImageToVideo 替换 latent
  if (o.mode === 'i2v' && o.imagePath) {
    base['20'] = { class_type: 'LoadImage', inputs: { image: o.imagePath } };
    base['21'] = {
      class_type: 'WanImageToVideo',
      inputs: {
        width: o.width, height: o.height, length: o.frames, batch_size: 1,
        positive: ['4', 0], negative: ['5', 0], vae: ['3', 0], start_image: ['20', 0]
      }
    };
    base['8'].inputs.positive = ['21', 0];
    base['8'].inputs.negative = ['21', 1];
    base['8'].inputs.latent_image = ['21', 2];
    delete base['7'];
  }

  return base;
}

async function generateVideo() {
  const btn = $('#vidGenerate');
  const prompt = $('#vidPrompt').value.trim();
  const model = $('#vidModel').value;
  const mode = $('#vidMode').value;

  if (!prompt) return toast('先写提示词', true);
  if (!model) return toast('没有可用的视频模型，先连 ComfyUI', true);
  if (mode === 'i2v' && !state.vid.imagePath) return toast('图生视频要先选一张图', true);

  const wf = buildVideoWorkflow({
    mode,
    imagePath: state.vid.imagePath,
    unet: model,
    clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
    vae: 'wan_2.1_vae.safetensors',
    positive: prompt,
    negative: 'low quality, blurry, distorted, watermark',
    width: parseInt($('#vidWidth').value, 10) || 480,
    height: parseInt($('#vidHeight').value, 10) || 832,
    frames: parseInt($('#vidFrames').value, 10) || 81,
    steps: parseInt($('#vidSteps').value, 10) || 20,
    cfg: 6,
    seed: Math.floor(Math.random() * 1e15)
  });

  btn.disabled = true;
  const t0 = Date.now();
  const grid = $('#vidResults');

  try {
    const base = comfyBase();
    toast('已提交，排队中…');
    const promptId = await wb.comfySubmit({ base, workflow: wf, clientId: makeClientId() });

    const res = await waitComfy(promptId);
    const vids = (res.items || []).filter((i) => i.type === 'video');
    if (!vids.length) throw new Error('没有产出视频');

    if (grid.querySelector('.empty')) grid.innerHTML = '';

    const cost = ((Date.now() - t0) / 60).toFixed(1);
    vids.forEach((it) => {
      const card = document.createElement('div');
      card.className = 'result-item';
      card.style.gridColumn = 'span 2';
      card.innerHTML = `
        <video src="${esc(it.url)}" controls loop></video>
        <div class="meta">
          <span>${esc(it.filename)}</span>
          <span class="mini-actions">
            <button class="act-save">保存</button>
            <button class="act-open">新窗口</button>
          </span>
        </div>`;
      card.querySelector('.act-open').addEventListener('click', () => window.open(it.url));
      card.querySelector('.act-save').addEventListener('click', (e) =>
        saveResult(it.url, it.filename || 'video.webm', e.target)
      );
      grid.prepend(card);
    });

    toast(`视频生成完成，用时 ${cost} 分钟`);
  } catch (e) {
    toast('视频生成失败：' + e.message.slice(0, 80), true);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------
   转写
   ------------------------------------------------------------------ */

async function startTranscribe() {
  const path = state.asr.path;
  if (!path) return toast('先选文件', true);

  const btn = $('#asrStart');
  const status = $('#asrStatus');
  const out = $('#asrText');

  btn.disabled = true;
  status.innerHTML = '<span class="spin"></span> 转写中…';
  out.value = '';

  try {
    const engine = $('#asrEngine').value;
    let text = '';

    if (engine === 'openai') {
      const provider = state.config.clouds.find((c) => c.key);
      if (!provider) throw new Error('设置里没有配置云端 API Key');
      const r = await wb.transcribeFile({
        url: provider.base.replace(/\/+$/, '') + '/audio/transcriptions',
        key: provider.key,
        model: $('#asrModel').value.trim() || 'whisper-1',
        file: path
      });
      text = r.text || '';
    } else {
      const r = await wb.transcribeLocal({ file: path, lang: $('#asrLang').value });
      text = r.text || '';
    }

    out.value = text;
    status.textContent = text ? `完成 · ${text.length} 字` : '完成，但没识别出内容';
    toast('转写完成');
  } catch (e) {
    status.textContent = '失败';
    out.value = '错误：' + e.message;
    toast('转写失败：' + e.message.slice(0, 70), true);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------
   模型库
   ------------------------------------------------------------------ */

function renderModelDirs() {
  const box = $('#modelDirs');
  box.innerHTML = '';
  if (!state.config.modelDirs.length) {
    box.innerHTML = '<span class="hint">还没设置模型目录，点右边「添加目录」</span>';
    return;
  }
  state.config.modelDirs.forEach((d) => {
    const span = document.createElement('span');
    span.className = 'dir-tag';
    span.textContent = d;
    span.title = d;
    box.appendChild(span);
  });
}

async function scanModels() {
  const dirs = state.config.modelDirs;
  const note = $('#modelNote');
  const body = $('#modelBody');

  if (!dirs.length) {
    // 尝试自动填充默认目录
    const auto = await wb.defaultModelDirs();
    if (auto.length) {
      state.config.modelDirs = auto;
      renderModelDirs();
      renderConfigDirs();
    } else {
      note.textContent = '还没设置目录。点「添加目录」，指向你放模型的文件夹。';
      return;
    }
  }

  note.innerHTML = '<span class="spin"></span> 扫描中…';
  body.innerHTML = '<tr><td colspan="6" class="muted center">扫描中…</td></tr>';

  try {
    const r = await wb.scanModels(state.config.modelDirs);
    state.models = r.models || [];
    renderModels();
    const totalSize = state.models.reduce((a, m) => a + m.size, 0);
    note.textContent = `共 ${state.models.length} 个文件 · 合计 ${(totalSize / 1024 ** 3).toFixed(1)} GB`;
  } catch (e) {
    note.textContent = '扫描失败：' + e.message;
    toast('扫描失败', true);
  }
}

function renderModels() {
  const body = $('#modelBody');
  const kw = state.modelKeyword.toLowerCase();
  const kind = state.modelFilter;

  const list = state.models.filter((m) => {
    if (kind !== 'all' && m.kind !== kind) return false;
    if (kw && !m.name.toLowerCase().includes(kw)) return false;
    return true;
  });

  if (!list.length) {
    body.innerHTML = '<tr><td colspan="6" class="muted center">没有匹配的模型</td></tr>';
    return;
  }

  body.innerHTML = list.map((m) => `
    <tr>
      <td class="model-name" title="${esc(m.path)}">${esc(m.name)}</td>
      <td><span class="tag ${esc(m.kind)}">${esc(kindLabel(m.kind))}</span></td>
      <td class="muted">${esc(m.ext)}</td>
      <td class="muted">${esc(m.quant || '—')}</td>
      <td class="muted">${esc(m.sizeText)}</td>
      <td><button class="btn ghost tiny" data-folder="${esc(m.path)}">定位</button></td>
    </tr>`).join('');

  body.onclick = (e) => {
    const t = e.target.dataset.folder;
    if (t) wb.showInFolder(t);
  };
}

function kindLabel(k) {
  return {
    text: '文本', image: '图像', video: '视频',
    audio: '音频', component: '组件', other: '其他'
  }[k] || '其他';
}

/* ==================================================================
   模型市场
   ================================================================== */

function fmtNum(n) {
  if (!n) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

function fmtSpeed(bps) {
  if (!bps || bps < 1) return '';
  if (bps >= 1024 * 1024) return (bps / 1024 / 1024).toFixed(2) + ' MB/s';
  return (bps / 1024).toFixed(0) + ' KB/s';
}

function currentSort() {
  const r = document.querySelector('input[name="mksort"]:checked');
  return r ? r.value : 'downloads';
}

/** 从仓库名猜参数量（8B / 27B / 4B），用于硬件适配判断 */
function guessParams(id) {
  const m = String(id).match(/(\d+(?:\.\d+)?)\s*[Bb](?![a-zA-Z])/);
  return m ? parseFloat(m[1]) : 0;
}

/** Q4 量化后大致的体积（GB），经验值 */
function estimateSizeGB(id) {
  const p = guessParams(id);
  return p ? p * 0.62 : 0;
}

function gpuFitLevel(id) {
  const vramGB = (state.gpu.totalMB || 0) / 1024;
  const est = estimateSizeGB(id);
  if (!vramGB || !est) return 'unknown';
  return est <= vramGB * 0.95 ? 'fit' : 'heavy';
}

/** 按文件体积 + 显存给三档建议：能跑 / 吃力 / 过大 */
function fileFitLevel(sizeBytes) {
  const vramGB = (state.gpu.totalMB || 0) / 1024;
  if (!vramGB || !sizeBytes) return 'unknown';
  const sizeGB = sizeBytes / 1024 ** 3;
  if (sizeGB <= vramGB * 0.85) return 'fit';
  if (sizeGB <= vramGB * 1.6) return 'tight';
  return 'over';
}

async function doMarketSearch() {
  const q = $('#mkSearch').value.trim();
  if (!q) return toast('先输入关键词', true);

  const box = $('#mkResults');
  box.innerHTML = '<div class="empty"><p><span class="spin"></span> 搜索中…</p></div>';

  const fmts = [];
  if ($('#mkFmtGGUF').checked) fmts.push('gguf');
  if ($('#mkFmtMLX').checked) fmts.push('mlx');
  const filter = fmts.length === 1 ? fmts[0] : '';

  const r = await wb.marketSearch({ query: q, limit: 40, sort: currentSort(), filter });

  if (!r.ok) {
    box.innerHTML = `<div class="empty"><p>搜索失败：${esc(friendlyErr(r.error))}</p></div>`;
    return;
  }

  state.market.items = r.items;
  renderMarketList();
}

/** 打开模型市场时自动加载推荐的热门模型（按下载量） */
async function loadRecommendedModels() {
  state.market.loaded = true;
  const box = $('#mkResults');
  box.innerHTML = '<div class="empty"><p><span class="spin"></span> 加载推荐模型…</p></div>';

  const fmts = [];
  if ($('#mkFmtGGUF').checked) fmts.push('gguf');
  if ($('#mkFmtMLX').checked) fmts.push('mlx');
  const filter = fmts.length === 1 ? fmts[0] : '';

  const r = await wb.marketSearch({ query: '', limit: 40, sort: 'downloads', filter });

  if (!r.ok) {
    box.innerHTML = `<div class="empty"><p>加载推荐失败：${esc(friendlyErr(r.error))}。可以点「刷新」或直接搜索。</p></div>`;
    return;
  }

  state.market.items = r.items;
  renderMarketList();
  if (r.items.length) {
    const title = $('#mkRecoTitle');
    if (title) title.style.display = '';
  }
}

/** 列表渲染（含格式 / 硬件二次过滤） */
function renderMarketList() {
  const box = $('#mkResults');
  const fitOnly = $('#mkFitOnly').checked;

  const fmts = [];
  if ($('#mkFmtGGUF').checked) fmts.push('gguf');
  if ($('#mkFmtMLX').checked) fmts.push('mlx');

  let items = state.market.items.slice();

  // 两个格式都选就不在前端过滤（后端已按需过滤）
  if (fmts.length === 1) {
    items = items.filter((m) => (m.tags || []).some((t) => String(t).toLowerCase() === fmts[0]));
  }
  if (fitOnly) {
    items = items.filter((m) => gpuFitLevel(m.id) !== 'heavy');
  }

  if (!items.length) {
    box.innerHTML = '<div class="empty"><p>没有符合筛选条件的模型，放宽一点试试。</p></div>';
    return;
  }

  box.innerHTML = '';
  items.forEach((m) => {
    const fit = gpuFitLevel(m.id);
    const p = guessParams(m.id);
    const tags = (m.tags || [])
      .filter((t) => !['gguf', 'mlx', 'transformers'].includes(String(t).toLowerCase()))
      .slice(0, 2);

    const el = document.createElement('div');
    el.className = 'mk-item';
    el.dataset.id = m.id;
    el.innerHTML = `
      <div class="rowtop">
        <span class="mkid">${esc(m.id)}</span>
        ${m.gated ? '<span class="badge locked" title="需要登录并同意协议才能下载">需登录</span>' : ''}
        ${p ? `<span class="badge ${fit === 'fit' ? 'fit' : 'heavy'}">${p}B${fit === 'fit' ? ' · 能跑' : ' · 吃力'}</span>` : ''}
      </div>
      ${tags.length ? `<div class="mkdesc">${tags.map(esc).join(' · ')}</div>` : ''}
      <div class="mkmeta">
        <span>下载 ${fmtNum(m.downloads)}</span>
        <span>♥ ${fmtNum(m.likes)}</span>
        <span>${esc(m.updated)}</span>
      </div>`;
    el.addEventListener('click', () => selectMarketItem(m.id, el));
    box.appendChild(el);
  });
}

async function selectMarketItem(id, el) {
  $$('.mk-item').forEach((x) => x.classList.remove('active'));
  if (el) el.classList.add('active');
  state.market.selectedId = id;

  const detail = $('#mkDetail');
  detail.innerHTML = '<p class="hint"><span class="spin"></span> 读取模型信息…</p>';

  const d = await wb.marketDetail({ id, withReadme: true });

  if (!d.ok) {
    detail.innerHTML = `<p class="hint">读取失败：${esc(friendlyErr(d.error))}</p>`;
    return;
  }

  renderMarketDetail(d);

  const filesBox = document.getElementById('mkFilesBox');
  if (!filesBox) return;
  filesBox.innerHTML = '<p class="hint"><span class="spin"></span> 读取文件列表…</p>';

  const f = await wb.marketFiles({ id });
  const box2 = document.getElementById('mkFilesBox');
  if (!box2) return;

  if (!f.ok) {
    box2.innerHTML = `<p class="hint">${esc(friendlyErr(f.error))}</p>`;
    return;
  }

  if (!f.files.length) {
    box2.innerHTML = '<p class="hint">这个仓库里没有可直接下载的模型文件。</p>';
    return;
  }

  box2.innerHTML = '';
  f.files.forEach((file) => {
    const fit = fileFitLevel(file.size);
    const fitLabel = fit === 'fit' ? (isEn() ? 'Fits' : '能跑')
      : fit === 'tight' ? (isEn() ? 'Tight' : '吃力')
      : fit === 'over' ? (isEn() ? 'Too big' : '过大') : '';
    const fitBadge = fitLabel ? `<span class="fit-badge ${fit}">${fitLabel}</span>` : '';
    const quant = file.quant ? `<span class="fquant">${esc(file.quant)}</span>` : '';

    const row = document.createElement('div');
    row.className = 'file-row';
    row.innerHTML = `
      <span class="fname" title="${esc(file.path)}">${esc(pathBasename(file.path))}</span>
      ${quant}
      <span class="fsize">${esc(file.sizeText)}</span>
      ${fitBadge}
      <button class="btn tiny primary">下载</button>`;

    const btn = row.querySelector('button');
    btn.addEventListener('click', () => beginDownload(id, file, btn));
    box2.appendChild(row);
  });
}

function renderMarketDetail(d) {
  const detail = $('#mkDetail');

  const CAP_RULES = [
    [/vision|image-text|multimodal|image-to-text/i, 'vision', '视觉'],
    [/tool|function-call/i, 'tool', '工具调用'],
    [/reason|thinking|chain-of-thought/i, 'reason', '推理'],
    [/code|coding/i, '', '代码'],
    [/audio|speech|asr/i, '', '音频'],
    [/conversat|chat|instruct/i, '', '对话']
  ];

  const tagStr = (d.tags || []).join(' ');
  const caps = [];
  const seen = new Set();
  for (const [re, cls, label] of CAP_RULES) {
    if (re.test(tagStr) && !seen.has(label)) {
      seen.add(label);
      caps.push(`<span class="cap ${cls}">${label}</span>`);
    }
  }

  const gpuName = (state.gpu.gpus && state.gpu.gpus[0] && state.gpu.gpus[0].name) || '';
  const vramGB = (state.gpu.totalMB || 0) / 1024;
  const vramTip = gpuName
    ? (isEn()
      ? `Your ${gpuName.replace(/^NVIDIA\s+/i, '')} has ${vramGB.toFixed(0)} GB VRAM — pick a version with the green "Fits" tag.`
      : `你的 ${gpuName.replace(/^NVIDIA\s+/i, '')} 有 ${vramGB.toFixed(0)} GB 显存，选带绿色「能跑」的版本最稳。`)
    : '';

  detail.innerHTML = `
    <div class="mk-detail-head">
      <h4>${esc(d.id)}</h4>
      <div class="mk-stats">
        <span>↓ ${fmtNum(d.downloads)}</span>
        <span>♥ ${fmtNum(d.likes)}</span>
        <span>${esc(d.updated)}</span>
        ${d.pipeline ? `<span>${esc(d.pipeline)}</span>` : ''}
      </div>
    </div>

    <div class="mk-attrs">
      <div><label>参数</label><b>${esc(d.paramsText || '—')}</b></div>
      <div><label>架构</label><b>${esc(d.architecture || '—')}</b></div>
      <div><label>许可</label><b>${esc(d.license || '—')}</b></div>
    </div>

    ${caps.length ? `<div class="mk-caps">${caps.join('')}</div>` : ''}

    <h5>下载选项</h5>
    ${vramTip ? `<p class="mk-vram-tip">${vramTip}</p>` : ''}
    <div id="mkFilesBox"></div>

    ${d.readme ? `<h5>README</h5><pre class="mk-readme">${esc(d.readme)}</pre>` : ''}
  `;
}

async function beginDownload(modelId, file, btn) {
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const r = await wb.downloadStart({
      modelId,
      fileName: file.path,
      size: file.size,
      kind: file.kind
    });
    btn.textContent = '已加入';
    toast('已开始下载 ' + pathBasename(file.path));
    if (r && r.id) {
      state.downloads.set(r.id, {
        id: r.id, fileName: pathBasename(file.path), modelId,
        received: 0, total: file.size, speed: 0, status: 'pending', error: ''
      });
      renderDownloads();
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '下载';
    toast('启动下载失败：' + friendlyErr(e.message), true);
  }
}

function pathBasename(p) {
  return String(p || '').split(/[\\/]/).pop();
}

function renderDownloads() {
  const box = $('#dlQueue');
  const list = Array.from(state.downloads.values());

  if (!list.length) {
    box.innerHTML = '';
    return;
  }

  box.innerHTML = '';
  list.forEach((d) => {
    const pct = d.total ? Math.min(100, (d.received / d.total) * 100) : 0;
    const el = document.createElement('div');
    el.className = 'dl-item ' + d.status;

    let stat = '';
    if (d.status === 'done') stat = '完成';
    else if (d.status === 'error') stat = '失败';
    else if (d.status === 'cancelled') stat = '已取消';
    else {
      stat = `${(pct).toFixed(0)}%` + (d.total ? ` · ${fmtSizeStr(d.received)}/${fmtSizeStr(d.total)}` : '') + (d.speed ? ` · ${fmtSpeed(d.speed)}` : '');
    }

    el.innerHTML = `
      <div class="dl-top">
        <span class="dl-name" title="${esc(d.modelId + '/' + d.fileName)}">${esc(d.fileName)}</span>
        <span class="dl-stat">${esc(stat)}</span>
      </div>
      <div class="dl-bar"><i style="width:${pct.toFixed(1)}%"></i></div>`;

    box.appendChild(el);
  });
}

function fmtSizeStr(b) {
  if (!b) return '0';
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + 'G';
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(0) + 'M';
  return (b / 1024).toFixed(0) + 'K';
}

/* ==================================================================
   对话记忆
   ================================================================== */

async function saveCurrentConversation() {
  if (!state.chat.messages.length) return;

  if (!state.chat.convId) {
    state.chat.convId = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    state.chat.createdAt = Date.now();
  }

  if (!state.chat.convTitle) {
    const first = state.chat.messages.find((m) => m.role === 'user');
    state.chat.convTitle = (first ? first.content : '新对话').replace(/\s+/g, ' ').slice(0, 32);
  }

  const conv = {
    id: state.chat.convId,
    title: state.chat.convTitle,
    createdAt: state.chat.createdAt || Date.now(),
    updatedAt: Date.now(),
    provider: state.chat.provider,
    model: state.chat.model,
    messages: state.chat.messages
  };

  try {
    await wb.convSave(conv);
    scheduleSessionRefresh();
    persistResume();
  } catch { /* 存盘失败不影响对话 */ }
}

/** 记住「上次用到的会话和模型」，供下次启动恢复 */
async function persistResume() {
  if (!state.config.resumeOnStart) return;
  state.config.lastConvId = state.chat.convId || '';
  state.config.lastProvider = state.chat.provider || '';
  state.config.lastModel = state.chat.model || '';
  try { await wb.configSave(state.config); } catch { /* 记不住也不影响使用 */ }
}

/** 启动恢复：打开上次的对话（不切视图、不打扰） */
async function resumeLastSession() {
  if (!state.config.resumeOnStart) return;
  if (!state.config.lastConvId) return;

  const conv = await wb.convLoad(state.config.lastConvId);
  if (!conv || !conv.messages || !conv.messages.length) return;

  state.chat.messages = conv.messages;
  state.chat.convId = conv.id;
  state.chat.convTitle = conv.title || '';
  state.chat.createdAt = conv.createdAt;

  const scroll = $('#chatScroll');
  scroll.innerHTML = '';
  state.chat.messages.forEach((m) => {
    const bodyEl = appendMessage(m.role, m.content || '');
    if (m.role === 'assistant' && m.reasoning) {
      renderAssistantBody(bodyEl, m.reasoning, m.content || '');
    }
  });
  refreshSessionList();
}

/* ==================================================================
   对话页左侧会话列表
   ================================================================== */

let sessionRefreshTimer = null;

function scheduleSessionRefresh() {
  clearTimeout(sessionRefreshTimer);
  sessionRefreshTimer = setTimeout(refreshSessionList, 500);
}

async function refreshSessionList() {
  const box = $('#sessionList');
  if (!box) return;

  const list = await wb.convList();
  const kw = ($('#sessionSearch').value || '').trim().toLowerCase();
  const filtered = kw ? list.filter((c) => String(c.title).toLowerCase().includes(kw)) : list;

  if (!filtered.length) {
    const empty = kw ? (isEn() ? 'No match' : '没找到匹配的对话') : (isEn() ? 'No chats yet' : '还没有对话');
    box.innerHTML = `<p class="hint" style="padding:12px 4px">${empty}</p>`;
    return;
  }

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yestStart = todayStart - 86400000;

  const groups = { today: [], yesterday: [], earlier: [] };
  for (const c of filtered) {
    const t = c.updatedAt || 0;
    if (t >= todayStart) groups.today.push(c);
    else if (t >= yestStart) groups.yesterday.push(c);
    else groups.earlier.push(c);
  }

  const LABELS = isEn()
    ? { today: 'Today', yesterday: 'Yesterday', earlier: 'Earlier' }
    : { today: '今天', yesterday: '昨天', earlier: '更早' };
  box.innerHTML = '';

  for (const key of ['today', 'yesterday', 'earlier']) {
    if (!groups[key].length) continue;

    const label = document.createElement('div');
    label.className = 'session-group';
    label.textContent = LABELS[key];
    box.appendChild(label);

    groups[key].forEach((c) => {
      const el = document.createElement('div');
      el.className = 'session-item' + (c.id === state.chat.convId ? ' active' : '');
      el.innerHTML = `
        <div class="st">${esc(c.title)}</div>
        <div class="sm">
          <span>${c.count} ${isEn() ? (c.count === 1 ? 'msg' : 'msgs') : '条'} · ${fmtTime(c.updatedAt)}</span>
          <span class="sdel" data-del="${esc(c.id)}">${isEn() ? 'Delete' : '删除'}</span>
        </div>`;

      el.addEventListener('click', (e) => {
        const del = e.target.dataset.del;

        if (del) {
          e.stopPropagation();
          wb.convDelete(del).then(() => {
            if (state.chat.convId === del) newChat(true);
            refreshSessionList();
            refreshConversations();
            toast('对话已删除');
          });
          return;
        }

        if (c.id === state.chat.convId) return;
        loadConversation(c.id);
      });

      box.appendChild(el);
    });
  }
}

function newChat(silent) {
  state.chat.messages = [];
  state.chat.convId = null;
  state.chat.convTitle = '';
  state.chat.createdAt = null;
  clearAttachment();

  $('#chatScroll').innerHTML = `<div class="empty" id="chatEmpty">
    <div class="empty-icon">◐</div>
    <p>选一个模型，开始对话。本地和云端的模型可以混着用。</p>
  </div>`;

  refreshSessionList();
  if (!silent) $('#chatInput').focus();
}

async function refreshConversations() {
  const box = $('#convList');
  const list = await wb.convList();

  if (!list.length) {
    box.innerHTML = '<p class="hint">还没有保存的对话</p>';
    return;
  }

  box.innerHTML = '';
  list.forEach((c) => {
    const el = document.createElement('div');
    el.className = 'conv-item';
    el.innerHTML = `
      <div class="ct">${esc(c.title)}</div>
      <div class="cs">
        <span>${c.count} 条 · ${fmtTime(c.updatedAt)}</span>
        <span class="cdel" data-del="${esc(c.id)}">删除</span>
      </div>`;

    el.addEventListener('click', (e) => {
      if (e.target.dataset.del) {
        e.stopPropagation();
        wb.convDelete(e.target.dataset.del).then(() => {
          refreshConversations();
          toast('已删除');
        });
        return;
      }
      loadConversation(c.id);
    });

    box.appendChild(el);
  });
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

async function loadConversation(id) {
  const conv = await wb.convLoad(id);
  if (!conv) return toast('读取失败', true);

  state.chat.messages = conv.messages || [];
  state.chat.convId = conv.id;
  state.chat.convTitle = conv.title || '';
  state.chat.createdAt = conv.createdAt;

  // 恢复界面
  const scroll = $('#chatScroll');
  scroll.innerHTML = '';
  state.chat.messages.forEach((m) => {
    const bodyEl = appendMessage(m.role, m.content || '');
    if (m.role === 'assistant' && m.reasoning) {
      renderAssistantBody(bodyEl, m.reasoning, m.content || '');
    }
  });

  switchView('chat');
  refreshSessionList();
  toast(`已载入「${conv.title}」（${state.chat.messages.length} 条）`);
}

/* ==================================================================
   知识库
   ================================================================== */

async function importKnowledge() {
  const files = await wb.pickFiles([
    { name: '文档', extensions: ['txt', 'md', 'markdown', 'csv', 'json', 'log', 'py', 'js', 'c', 'h', 'pdf', 'docx'] }
  ]);
  if (!files.length) return;

  toast('正在切分并入库…');
  const res = await wb.kbImport(files);

  const ok = res.filter((r) => r.ok);
  const bad = res.filter((r) => !r.ok);

  refreshKnowledge();

  if (ok.length) {
    toast(`已入库 ${ok.length} 个文件，共 ${ok.reduce((a, r) => a + r.chunks, 0)} 个片段`);
  }
  if (bad.length) {
    const msg = bad.map((r) => `${pathBasename(r.path)}：${r.error}`).join('；');
    toast('部分失败 — ' + msg.slice(0, 100), true);
  }
}

async function refreshKnowledge() {
  const box = $('#kbList');
  const list = await wb.kbList();

  if (!list.length) {
    box.innerHTML = '<p class="hint">还没有导入文档。点右上「导入文件」。</p>';
    return;
  }

  box.innerHTML = '';
  list.forEach((d) => {
    const el = document.createElement('div');
    el.className = 'kb-item';
    el.innerHTML = `
      <span class="kbn" title="${esc(d.name)}">${esc(d.name)}</span>
      <span class="kbs">${d.chunkCount} 段 · ${fmtSizeStr(d.size)}</span>
      <button class="btn ghost tiny" data-kdel="${esc(d.id)}">移除</button>`;
    el.querySelector('[data-kdel]').addEventListener('click', async () => {
      await wb.kbDelete(d.id);
      refreshKnowledge();
      toast('已移除');
    });
    box.appendChild(el);
  });
}

async function testRecall() {
  const q = $('#recallQuery').value.trim();
  if (!q) return toast('先输入问题', true);

  const box = $('#recallList');
  box.innerHTML = '<p class="hint"><span class="spin"></span> 检索中…</p>';

  const hits = await wb.kbSearch({ query: q, topK: 4 });

  if (!hits.length) {
    box.innerHTML = '<p class="hint">没找到相关内容。可能这个词在文档里没出现，或者文档还没导入。</p>';
    return;
  }

  box.innerHTML = '';
  hits.forEach((h) => {
    const el = document.createElement('div');
    el.className = 'recall-item';
    el.innerHTML = `
      <div class="src">
        <span>${esc(h.docName)} · 第 ${h.index + 1} 段</span>
        <span>得分 ${h.score.toFixed(2)}</span>
      </div>${esc(h.text.slice(0, 500))}`;
    box.appendChild(el);
  });
}

/* ==================================================================
   存储路径
   ================================================================== */

const PATH_LABELS = {
  models: '模型库',
  conversations: '对话记录',
  knowledge: '知识库',
  downloads: '下载目录',
  scratch: '临时文件',
  exports: '导出目录'
};

async function loadPathInfo() {
  const p = await wb.pathsInfo();
  state.paths = p.paths || {};

  const box = $('#pathRows');
  if (!box) return;
  box.innerHTML = '';

  for (const key of Object.keys(PATH_LABELS)) {
    const val = state.paths[key] || '—';
    const row = document.createElement('div');
    row.className = 'path-row';
    row.innerHTML = `
      <span class="plabel">${PATH_LABELS[key]}</span>
      <span class="pval" title="${esc(val)}">${esc(val)}</span>
      <button class="btn ghost tiny" data-change="${key}">改</button>
      <button class="btn ghost tiny" data-open="${key}">开</button>`;
    box.appendChild(row);
  }

  box.onclick = async (e) => {
    const ck = e.target.dataset.change;
    const op = e.target.dataset.open;

    if (ck) {
      const dirs = await wb.pickDirectory();
      if (!dirs.length) return;
      const r = await wb.changePath({ key: ck, dir: dirs[0] });
      if (!r.ok) return toast('切换失败：' + r.error, true);
      await loadPathInfo();
      syncModelDirsFromPaths();
      toast(PATH_LABELS[ck] + ' 已切换');
    } else if (op) {
      wb.openDataDir(op);
    }
  };
}

/** 模型库位置变了，模型扫描目录跟着变 */
function syncModelDirsFromPaths() {
  if (state.paths && state.paths.models) {
    state.config.modelDirs = [state.paths.models];
    renderModelDirs();
    renderConfigDirs();
  }
}

async function changeRoot() {
  const dirs = await wb.pickDirectory();
  if (!dirs.length) return;

  const res = await wb.changeRoot(dirs[0]);
  if (!res.ok) return toast('迁移失败：' + res.error, true);

  await loadPathInfo();
  syncModelDirsFromPaths();
  toast('已整体迁移到 ' + dirs[0]);
}

async function resetPaths() {
  const r = await wb.resetPaths();
  if (!r || !r.ok) return toast('恢复默认失败', true);
  await loadPathInfo();
  syncModelDirsFromPaths();
  toast('已恢复默认位置');
}

/* ==================================================================
   账号（HuggingFace Token）
   ================================================================== */

async function refreshHfStatus() {
  const el = $('#hfStatus');
  if (!el) return;

  try {
    const s = await wb.hfStatus();

    if (s.loggedIn) {
      const who = s.user.fullname || s.user.name || '（未命名账号）';
      el.textContent = '已登录：' + who + (s.user.plan ? ' · ' + s.user.plan : '');
      el.style.color = 'var(--ok)';
    } else if (s.stale) {
      el.textContent = 'Token 失效了，重新填一个';
      el.style.color = 'var(--err)';
    } else {
      el.textContent = '未登录 · 只能下载公开模型';
      el.style.color = '';
    }
  } catch {
    el.textContent = '状态未知';
    el.style.color = '';
  }
}

async function verifyHfToken() {
  const input = $('#hfToken');
  const btn = $('#hfVerify');
  const token = input.value.trim();

  if (!token) return toast('先把 Token 粘进来', true);

  btn.disabled = true;
  btn.textContent = '验证中';

  const r = await wb.hfSetToken(token);

  btn.disabled = false;
  btn.textContent = '验证';

  if (!r.ok) {
    $('#hfStatus').textContent = r.error;
    $('#hfStatus').style.color = 'var(--err)';
    return toast('验证没通过', true);
  }

  await refreshHfStatus();
  toast('登录成功，现在可以下 gated 模型了');
}

async function clearHfToken() {
  const r = await wb.hfSetToken('');
  if (!r || !r.ok) return;
  $('#hfToken').value = '';
  await refreshHfStatus();
  toast('已清除 Token');
}

/* ==================================================================
   语言
   ================================================================== */

const LANG_ZH = {
  'msgs': '条',
  'no chats': '还没有对话',
  'not found': '没找到匹配的对话'
};

function isEn() {
  return window.__lang === 'en';
}

/** 界面语言初始化：数据渲染完再跑，这样动态内容也能被替换 */
function initLang() {
  const lang = state.config.lang === 'en' ? 'en' : 'zh';
  window.__lang = lang;

  const sel = $('#cfgLang');
  if (sel) sel.value = lang;

  if (window.i18n) window.i18n.applyLang(lang);
  renderPrivacy();
}

async function switchLang(lang) {
  state.config.lang = lang;
  try {
    await wb.configSave(state.config);
  } catch { /* 存不上也不影响本次切换 */ }

  if (window.i18n) window.i18n.applyLang(lang);
  refreshSessionList();
  toast(lang === 'en' ? 'Reloading…' : '正在切换语言…');
  setTimeout(() => location.reload(), 350);
}

/* ==================================================================
   完全访问开关
   ================================================================== */

function updatePrivUI(full) {
  const btn = $('#privBtn');
  const label = $('#privLabel');
  const toggle = $('#privToggle');
  const title = $('#privTitle');
  if (!btn) return;

  btn.classList.toggle('on', full);

  if (label) label.textContent = full
    ? (isEn() ? 'Full access on' : '完全访问已开启')
    : (isEn() ? 'Allow full access' : '允许完全访问');

  if (toggle) toggle.checked = full;

  if (title) title.textContent = full
    ? (isEn() ? 'Full access is currently allowed.' : '当前权限为允许完全访问。')
    : (isEn() ? 'Currently in safe mode.' : '当前权限为安全模式。');
}

async function setPrivilege(full) {
  state.config.privilege = full ? 'full' : 'safe';

  try {
    await wb.configSave(state.config);
  } catch {
    toast(isEn() ? 'Failed to save' : '保存失败', true);
    updatePrivUI(!full);
    return;
  }

  updatePrivUI(full);

  toast(
    full
      ? (isEn() ? 'Full access enabled — commands and any file are now allowed' : '已开启完全访问：可执行命令、读写任意文件')
      : (isEn() ? 'Back to safe mode' : '已回到安全模式'),
    full
  );
}

async function initPrivilege() {
  try {
    const st = await wb.privilegeState();
    state.config.privilege = st.mode;
    updatePrivUI(st.full);
  } catch { /* 拿不到就按安全模式显示 */ }
}

/* ==================================================================
   下载源与显存监控
   ================================================================== */

async function initHfBase() {
  const base = await wb.hfBase();
  const sel = $('#cfgHfBase');
  const wrap = $('#hfBaseCustomWrap');
  const custom = $('#cfgHfBaseCustom');
  const now = $('#hfBaseNow');
  if (!sel) return;

  const preset = ['https://hf-mirror.com', 'https://huggingface.co'];

  if (preset.includes(base)) {
    sel.value = base;
    wrap.style.display = 'none';
  } else {
    sel.value = '__custom__';
    wrap.style.display = '';
    custom.value = base;
  }

  now.textContent = '当前：' + base;
}

async function applyHfBase(url) {
  const r = await wb.setHfBase(url);
  if (!r || !r.ok) return toast(r ? r.error : '切换失败', true);
  $('#hfBaseNow').textContent = '当前：' + r.base;
  toast('下载源已切换，缓存已清空');
}

/** 顶栏显存指示，接近吃满时变黄提醒 */
async function refreshVram() {
  const el = $('#vramBadge');
  if (!el) return;

  try {
    const g = await wb.gpuInfo();
    if (g.ok && g.gpus.length) {
      const gp = g.gpus[0];
      const usedPct = gp.totalMB ? Math.round((1 - gp.freeMB / gp.totalMB) * 100) : 0;
      el.textContent = isEn()
        ? `${gp.freeMB} / ${gp.totalMB} MB free`
        : `显存剩 ${gp.freeMB} / ${gp.totalMB} MB`;
      el.classList.toggle('warn', usedPct >= 92);
      el.title = isEn()
        ? `In use ${usedPct}%` + (usedPct >= 92 ? ' — nearly full, use a smaller model or fewer GPU layers' : '')
        : `已占用 ${usedPct}%` + (usedPct >= 92 ? '，快满了，换小模型或减少 GPU 层数' : '');
    } else {
      el.textContent = '显存 —';
      el.classList.remove('warn');
    }
  } catch { /* ignore */ }
}

/* ------------------------------------------------------------------
   事件绑定
   ------------------------------------------------------------------ */

function bindEvents() {
  /* --- 对话 --- */
  $('#chatProvider').addEventListener('change', (e) => {
    state.chat.provider = e.target.value;
    state.chat.model = '';
    refreshChatModels();
  });
  $('#chatModel').addEventListener('change', (e) => {
    state.chat.model = e.target.value;
    refreshCtxInfo();
    if (state.chat.model) persistResume();
    if (currentProvider() && currentProvider().kind === 'local') {
      bootLocalModel(e.target.value);
    }
  });

  $('#chatCtx').addEventListener('input', renderCtxInfo);
  $('#chatModelRefresh').addEventListener('click', refreshChatModels);
  $('#chatTemp').addEventListener('input', (e) => ($('#tempVal').textContent = e.target.value));
  $('#chatRepeat').addEventListener('input', (e) => {
    $('#rpVal').textContent = (+e.target.value).toFixed(2);
  });
  $('#chatTopP').addEventListener('input', (e) => {
    $('#tpVal').textContent = (+e.target.value).toFixed(2);
  });

  const input = $('#chatInput');
  input.addEventListener('input', () => autoGrow(input));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChat();
    }
  });
  $('#chatSend').addEventListener('click', () => {
    if (state.chat.busy) stopChat();
    else sendChat();
  });
  $('#chatAttach').addEventListener('click', pickAttachment);

  /* 拖拽文件到聊天框：先全局阻止默认（否则浏览器会直接打开文件），再在聊天区处理 */
  ['dragover', 'drop'].forEach((ev) => {
    document.addEventListener(ev, (e) => e.preventDefault());
  });
  const dropEl = $('#chatScroll');
  if (dropEl) {
    dropEl.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) {
        const f = files[0];
        if (f.path) loadAttachment(f.path);
        else toast(isEn() ? 'Cannot read the dropped file path' : '读不到拖进来的文件路径', true);
      }
    });
  }

  /* 粘贴文件 / 图片（截图）到输入框 */
  const chatInputEl = $('#chatInput');
  if (chatInputEl) {
    chatInputEl.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (!file) continue;
        // 复制的磁盘文件：有 path，走 loadAttachment
        if (file.path) {
          e.preventDefault();
          loadAttachment(file.path);
          return;
        }
        // 截图 / 复制的图片：无磁盘路径，转 dataUrl 作为图片附件
        if (item.type && item.type.startsWith('image/')) {
          e.preventDefault();
          const fr = new FileReader();
          fr.onload = () => {
            state.chat.attachment = {
              kind: 'image',
              name: isEn() ? 'pasted-image.png' : '粘贴的图片.png',
              size: file.size,
              dataUrl: fr.result
            };
            renderAttachment();
            toast(isEn() ? 'Image attached' : '图片已附加');
          };
          fr.readAsDataURL(file);
          return;
        }
      }
    });
  }

  const scrPop = $('#screenPop');

  $('#screenBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (scrPop.style.display === 'block') {
      scrPop.style.display = 'none';
    } else {
      openScreenPop();
    }
  });

  // 点弹层内部不要冒泡到文档，否则一点就关
  scrPop.addEventListener('click', (e) => e.stopPropagation());

  document.addEventListener('click', (e) => {
    const wrap = $('#screenWrap');
    if (wrap && scrPop.style.display === 'block' && !wrap.contains(e.target)) {
      scrPop.style.display = 'none';
    }
  });
  $('#attachRemove').addEventListener('click', clearAttachment);

  const side = $('#chatSide');
  $('#sideToggle').addEventListener('click', () => side.classList.toggle('open'));
  $('#cfgLang').addEventListener('change', (e) => switchLang(e.target.value));

  /* --- 完全访问开关 --- */
  const pop = $('#privPop');

  $('#privBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    pop.style.display = pop.style.display === 'block' ? 'none' : 'block';
  });

  $('#privToggle').addEventListener('change', (e) => setPrivilege(e.target.checked));

  document.addEventListener('click', (e) => {
    const wrap = $('#privWrap');
    if (wrap && pop && pop.style.display === 'block' && !wrap.contains(e.target)) {
      pop.style.display = 'none';
    }
  });
  $('#sideClose').addEventListener('click', () => side.classList.remove('open'));
  $('#sessionNew').addEventListener('click', () => newChat());
  $('#sessionSearch').addEventListener('input', refreshSessionList);

  $('#chatClear').addEventListener('click', () => {
    newChat();
    toast('已开新对话，之前的记录还在左边列表里');
  });

  /* --- 图像 --- */
  $('#imgGenerate').addEventListener('click', generateImage);
  $('#imgModel').addEventListener('change', (e) => (state.img.model = e.target.value));

  /* --- 视频 --- */
  $('#vidGenerate').addEventListener('click', generateVideo);
  $('#vidModel').addEventListener('change', (e) => (state.vid.model = e.target.value));
  $('#vidMode').addEventListener('change', (e) => {
    $('#vidImageWrap').style.display = e.target.value === 'i2v' ? '' : 'none';
  });
  $('#vidPickImage').addEventListener('click', async () => {
    const files = await wb.pickFiles([{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]);
    if (!files.length) return;
    state.vid.imagePath = files[0];
    $('#vidImagePath').value = files[0].split(/[\\/]/).pop();
  });

  /* --- 转写 --- */
  $('#asrStart').addEventListener('click', startTranscribe);
  $('#asrPick').addEventListener('click', async () => {
    const files = await wb.pickFiles([
      { name: '音视频', extensions: ['mp4', 'mkv', 'mov', 'avi', 'mp3', 'wav', 'm4a', 'flac', 'ogg', 'webm'] }
    ]);
    if (!files.length) return;
    state.asr.path = files[0];
    $('#asrPath').value = files[0].split(/[\\/]/).pop();
    $('#asrStatus').textContent = '已选择文件';
  });
  $('#asrEngine').addEventListener('change', (e) => {
    $('#asrModelWrap').style.display = e.target.value === 'openai' ? '' : 'none';
  });
  $('#asrCopy').addEventListener('click', () => {
    const t = $('#asrText').value;
    if (!t) return toast('还没有内容', true);
    navigator.clipboard.writeText(t).then(() => toast('已复制'));
  });
  $('#asrSave').addEventListener('click', async () => {
    const t = $('#asrText').value;
    if (!t) return toast('还没有内容', true);
    const p = await wb.saveText({ content: t, suggested: '转写结果.txt' });
    if (p) toast('已保存到 ' + p);
  });

  /* --- 模型库 --- */
  $('#addDir').addEventListener('click', async () => {
    const dirs = await wb.pickDirectory();
    if (!dirs.length) return;
    state.config.modelDirs = Array.from(new Set([...state.config.modelDirs, ...dirs]));
    renderModelDirs();
    renderConfigDirs();
    scanModels();
  });
  $('#scanNow').addEventListener('click', scanModels);

  $('#modelFilters').addEventListener('click', (e) => {
    if (!e.target.dataset.kind) return;
    $$('#modelFilters .chip').forEach((c) => c.classList.remove('active'));
    e.target.classList.add('active');
    state.modelFilter = e.target.dataset.kind;
    renderModels();
  });

  $('#modelSearch').addEventListener('input', (e) => {
    state.modelKeyword = e.target.value;
    renderModels();
  });

  /* --- 设置 --- */
  $('#saveConfig').addEventListener('click', saveConfig);
  $('#checkUpdate').addEventListener('click', doCheckUpdate);
  $('#addCloud').addEventListener('click', () => {
    state.config.clouds.push({
      id: 'cloud-' + Date.now(),
      name: '新服务',
      base: 'https://',
      key: '',
      model: ''
    });
    renderCloudList();
  });
  $('#cfgAddDir').addEventListener('click', async () => {
    const dirs = await wb.pickDirectory();
    if (!dirs.length) return;
    state.config.modelDirs = Array.from(new Set([...state.config.modelDirs, ...dirs]));
    renderConfigDirs();
    renderModelDirs();
  });
  $('#openConfig').addEventListener('click', async () => {
    const p = await wb.configPath();
    wb.showInFolder(p);
  });

  /* --- 顶栏 --- */
  $('#refreshServices').addEventListener('click', async () => {
    await probeServices();
    toast('服务状态已刷新');
  });

  /* --- 模型市场 --- */
  $('#mkGo').addEventListener('click', doMarketSearch);
  $('#mkSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doMarketSearch();
  });
  $('#mkOpenDir').addEventListener('click', () => wb.openDataDir('models'));

  // 只看能跑的：本地过滤即可
  $('#mkFitOnly').addEventListener('change', renderMarketList);

  // 改格式要重新搜（后端会按格式过滤）
  ['#mkFmtGGUF', '#mkFmtMLX'].forEach((sel) => {
    $(sel).addEventListener('change', () => {
      if (state.market.items.length) doMarketSearch();
    });
  });

  // 排序切换也重新搜
  $$('input[name="mksort"]').forEach((r) => {
    r.addEventListener('change', () => {
      if (state.market.items.length) doMarketSearch();
    });
  });

  /* --- 记忆页 --- */
  $('#convRefresh').addEventListener('click', refreshConversations);
  $('#kbImport').addEventListener('click', importKnowledge);
  $('#kbOpenDir').addEventListener('click', () => wb.openDataDir('knowledge'));
  $('#recallGo').addEventListener('click', testRecall);
  $('#recallQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') testRecall();
  });

  /* --- 存储路径 --- */
  $('#cfgChangeRoot').addEventListener('click', changeRoot);
  $('#cfgResetPaths').addEventListener('click', resetPaths);

  /* --- 账号 --- */
  $('#hfVerify').addEventListener('click', verifyHfToken);
  $('#hfClear').addEventListener('click', clearHfToken);
  $('#hfGetToken').addEventListener('click', () => {
    wb.openExternal('https://huggingface.co/settings/tokens');
  });
  $('#hfToken').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') verifyHfToken();
  });

  /* --- 下载源 --- */
  $('#cfgHfBase').addEventListener('change', async (e) => {
    const v = e.target.value;
    if (v === '__custom__') {
      $('#hfBaseCustomWrap').style.display = '';
      return;
    }
    $('#hfBaseCustomWrap').style.display = 'none';
    await applyHfBase(v);
  });

  $('#hfBaseApply').addEventListener('click', () => {
    const v = $('#cfgHfBaseCustom').value.trim();
    if (!v) return toast('先填地址', true);
    applyHfBase(v);
  });

  /* --- 下载进度 --- */
  wb.onDownloadProgress((d) => {
    state.downloads.set(d.id, d);
    renderDownloads();

    if (d.status === 'done') {
      toast('下载完成：' + d.fileName);
      scanModels();
      // 下载完自动检测：正在看本地 GGUF 来源的话，刷新模型列表
      if (currentProvider() && currentProvider().kind === 'local') {
        refreshChatModels();
      }
    } else if (d.status === 'error') {
      toast('下载失败：' + d.fileName + ' · ' + (d.error || ''), true);
    }
  });

  /* --- 本地推理引擎下载进度 --- */
  wb.onLlamaProgress((st) => {
    // 加载模型：真实进度（显存监控），更新进度条
    if (st.phase === 'load') {
      const pct = Math.round((st.loadProgress || 0) * 100);
      const used = st.loadUsedMB ? ` · ${(st.loadUsedMB / 1024).toFixed(1)} GB` : '';
      setLoadbarProgress(pct, (isEn() ? 'Loading model… ' : '正在加载模型… ') + pct + '%' + used);
      return;
    }
    // 下载运行库：更新进度条
    if (st.downloading) {
      const pct = st.total > 0 ? Math.round((st.progress / st.total) * 100) : 0;
      const bar = $('#modelLoadbar');
      if (bar && bar.style.display === 'none') showLoadbar('');
      setLoadbarProgress(pct, (isEn() ? 'Downloading runtime… ' : '下载运行库… ') + (st.total > 0 ? pct + '%' : ''));
    }
  });
}

/* ------------------------------------------------------------------
   启动
   ------------------------------------------------------------------ */

async function init() {
  bindEvents();
  await loadConfig();

  // 没设过模型目录就指向当前模型库位置
  try {
    const paths = await wb.pathsInfo();
    state.paths = paths.paths || {};
    if (!state.config.modelDirs || !state.config.modelDirs.length) {
      syncModelDirsFromPaths();
    }
  } catch { /* ignore */ }

  // 检测显卡，用于市场里的“能跑 / 吃力”判断
  try {
    const g = await wb.gpuInfo();
    state.gpu = g || { totalMB: 0, gpus: [] };
    const el = $('#mkGpuInfo');
    if (el) {
      if (g && g.ok && g.gpus.length) {
        const short = String(g.gpus[0].name).replace(/^NVIDIA\s+/i, '');
        el.textContent = `${short} · ${(g.totalMB / 1024).toFixed(1)} GB 显存`;
      } else {
        el.textContent = '没检测到 N 卡，适配判断不可用';
      }
    }
  } catch { /* ignore */ }

  const info = await wb.appInfo();
  $('#brandVersion').textContent = 'v' + info.version;
  $('#aboutList').innerHTML = `
    <dt>版本</dt><dd>${esc(info.version)}</dd>
    <dt>许可</dt><dd>MIT</dd>
    <dt>数据</dt><dd>全部保存在本机</dd>
    <dt>Electron</dt><dd>${esc(info.electron)}</dd>
    <dt>Chrome</dt><dd>${esc(info.chrome)}</dd>
    <dt>Node</dt><dd>${esc(info.node)}</dd>
    <dt>系统</dt><dd>${esc(info.platform)} ${esc(info.arch)}</dd>
    <dt>运行身份</dt><dd id="aboutElevated">检测中…</dd>`;

  wb.elevationState().then((st) => {
    const el = $('#aboutElevated');
    if (!el) return;
    el.textContent = st && st.elevated
      ? (isEn() ? 'Administrator' : '管理员')
      : (isEn() ? 'Standard user' : '普通用户');
    el.style.color = st && st.elevated ? '#6fd0ab' : 'var(--muted-2)';
  }).catch(() => {});

  renderModelDirs();
  await probeServices();
  await initHfBase();
  initLang();
  await initPrivilege();
  await refreshVram();
  await refreshSessionList();

  // 启动恢复：打开上次的对话（模型在 loadConfig → buildProviders 里已经选好了）
  await resumeLastSession();

  // 服务与显存状态定时刷新
  setInterval(() => {
    probeServices();
    refreshVram();
  }, 15000);

  // 模型列表在 loadConfig → buildProviders 里已经拉过一次，这里不再重复请求
}

document.addEventListener('DOMContentLoaded', init);

/* 排查用：暴露少量内部状态，只读，不影响功能 */
window.__wb = {
  state,
  gpuFitLevel,
  guessParams,
  estimateSizeGB
};
