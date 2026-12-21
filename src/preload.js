'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 渲染进程只能用这里暴露的方法，不直接接触 Node。
 */
contextBridge.exposeInMainWorld('wb', {
  /* 服务探测 */
  probeServices: () => ipcRenderer.invoke('probe-services'),

  /* 普通请求 */
  httpJson: (opts) => ipcRenderer.invoke('http-json', opts),

  /* 流式对话 */
  chatStream: (reqId, opts) => ipcRenderer.send('chat-stream', reqId, opts),
  chatAbort: (reqId) => ipcRenderer.send('chat-abort', reqId),
  onChatChunk: (cb) => {
    const h = (_e, reqId, chunk) => cb(reqId, chunk);
    ipcRenderer.on('chat-stream-chunk', h);
    return () => ipcRenderer.removeListener('chat-stream-chunk', h);
  },
  onChatDone: (cb) => {
    const h = (_e, reqId) => cb(reqId);
    ipcRenderer.on('chat-stream-done', h);
    return () => ipcRenderer.removeListener('chat-stream-done', h);
  },
  onChatError: (cb) => {
    const h = (_e, reqId, msg) => cb(reqId, msg);
    ipcRenderer.on('chat-stream-error', h);
    return () => ipcRenderer.removeListener('chat-stream-error', h);
  },

  /* 工具调用（function calling） */
  chatToolsStream: (reqId, opts) => ipcRenderer.send('chat-tools-stream', reqId, opts),
  onChatToolsStep: (cb) => {
    const h = (_e, reqId, payload) => cb(reqId, payload);
    ipcRenderer.on('chat-tools-step', h);
    return () => ipcRenderer.removeListener('chat-tools-step', h);
  },
  onChatToolsFinal: (cb) => {
    const h = (_e, reqId, payload) => cb(reqId, payload);
    ipcRenderer.on('chat-tools-final', h);
    return () => ipcRenderer.removeListener('chat-tools-final', h);
  },
  onChatToolsError: (cb) => {
    const h = (_e, reqId, msg) => cb(reqId, msg);
    ipcRenderer.on('chat-tools-error', h);
    return () => ipcRenderer.removeListener('chat-tools-error', h);
  },

  /* 模型扫描 */
  scanModels: (dirs) => ipcRenderer.invoke('scan-models', dirs),
  defaultModelDirs: () => ipcRenderer.invoke('default-model-dirs'),

  /* ComfyUI */
  comfySubmit: (payload) => ipcRenderer.invoke('comfy-submit', payload),
  comfyHistory: (payload) => ipcRenderer.invoke('comfy-history', payload),
  comfyModels: (payload) => ipcRenderer.invoke('comfy-models', payload),

  /* 文件与系统 */
  pickDirectory: () => ipcRenderer.invoke('pick-directory'),
  pickFiles: (filters) => ipcRenderer.invoke('pick-files', filters),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  appInfo: () => ipcRenderer.invoke('app-info'),
  checkUpdate: (baseUrl) => ipcRenderer.invoke('check-update', baseUrl),

  /* 本地推理引擎（llama.cpp） */
  llamaStatus: () => ipcRenderer.invoke('llama-status'),
  llamaEnsure: (backend) => ipcRenderer.invoke('llama-ensure', backend),
  localModels: (dirs) => ipcRenderer.invoke('local-models', dirs),
  localLlamaStart: (payload) => ipcRenderer.invoke('local-llama-start', payload),
  localLlamaStop: () => ipcRenderer.invoke('local-llama-stop'),
  onLlamaProgress: (cb) => {
    const h = (_e, st) => cb(st);
    ipcRenderer.on('llama-progress', h);
    return () => ipcRenderer.removeListener('llama-progress', h);
  },

  /* 文本保存 */
  saveText: (payload) => ipcRenderer.invoke('save-text', payload),

  /* 附件与结果保存 */
  readAttachment: (filePath) => ipcRenderer.invoke('read-attachment', filePath),
  saveToExports: (payload) => ipcRenderer.invoke('save-to-exports', payload),
  openExports: () => ipcRenderer.invoke('open-exports'),

  /* 音频转写 */
  transcribeFile: (payload) => ipcRenderer.invoke('transcribe-file', payload),
  transcribeLocal: (payload) => ipcRenderer.invoke('transcribe-local', payload),

  /* 配置 */
  configLoad: () => ipcRenderer.invoke('config-load'),
  configSave: (cfg) => ipcRenderer.invoke('config-save', cfg),
  configPath: () => ipcRenderer.invoke('config-path'),

  /* 路径 */
  pathsInfo: () => ipcRenderer.invoke('paths-info'),
  changeRoot: (root) => ipcRenderer.invoke('change-root', root),
  changePath: (payload) => ipcRenderer.invoke('change-path', payload),
  resetPaths: () => ipcRenderer.invoke('reset-paths'),
  openDataDir: (which) => ipcRenderer.invoke('open-data-dir', which),

  /* 硬件 */
  gpuInfo: () => ipcRenderer.invoke('gpu-info'),

  /* 账号 */
  hfSetToken: (token) => ipcRenderer.invoke('hf-set-token', token),
  hfStatus: () => ipcRenderer.invoke('hf-status'),
  hfBase: () => ipcRenderer.invoke('hf-base'),
  setHfBase: (url) => ipcRenderer.invoke('set-hf-base', url),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),

  /* 模型市场 */
  marketSearch: (payload) => ipcRenderer.invoke('market-search', payload),
  marketFiles: (payload) => ipcRenderer.invoke('market-files', payload),
  marketDetail: (payload) => ipcRenderer.invoke('market-detail', payload),
  downloadStart: (payload) => ipcRenderer.invoke('download-start', payload),
  downloadCancel: (id) => ipcRenderer.invoke('download-cancel', id),
  downloadList: () => ipcRenderer.invoke('download-list'),
  onDownloadProgress: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('download-progress', h);
    return () => ipcRenderer.removeListener('download-progress', h);
  },

  /* 对话记忆 */
  convSave: (conv) => ipcRenderer.invoke('conv-save', conv),
  convList: () => ipcRenderer.invoke('conv-list'),
  convLoad: (id) => ipcRenderer.invoke('conv-load', id),
  convDelete: (id) => ipcRenderer.invoke('conv-delete', id),
  convRecall: (payload) => ipcRenderer.invoke('conv-recall', payload),

  /* 运行身份 */
  elevationState: () => ipcRenderer.invoke('elevation-state'),

  /* 屏幕捕获 */
  listScreens: () => ipcRenderer.invoke('list-screens'),
  captureScreen: (payload) => ipcRenderer.invoke('capture-screen', payload),
  captureRegion: (payload) => ipcRenderer.invoke('capture-region', payload),
  modelCaps: (payload) => ipcRenderer.invoke('model-caps', payload),

  /* 执行层（受权限开关控制，当前界面没有入口） */
  privilegeState: () => ipcRenderer.invoke('privilege-state'),
  runCommand: (payload) => ipcRenderer.invoke('run-command', payload),
  readAny: (filePath) => ipcRenderer.invoke('read-any', filePath),
  writeAny: (payload) => ipcRenderer.invoke('write-any', payload),
  openLogs: () => ipcRenderer.invoke('open-logs'),

  /* 知识库 */
  kbImport: (paths) => ipcRenderer.invoke('kb-import', paths),
  kbList: () => ipcRenderer.invoke('kb-list'),
  kbDelete: (id) => ipcRenderer.invoke('kb-delete', id),
  kbSearch: (payload) => ipcRenderer.invoke('kb-search', payload)
});
