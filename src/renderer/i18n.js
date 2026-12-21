'use strict';

/**
 * 极简中英切换：
 * 不改 HTML 结构，按"中文原文 → 英文"映射遍历文本节点替换。
 * 每个节点第一次被翻译时记下原文，切回中文能完全还原。
 */

const I18N_EN = {
  /* 导航与标题 */
  '对话': 'Chat',
  '图像': 'Image',
  '视频': 'Video',
  '转写': 'Transcribe',
  '模型库': 'Models',
  '模型市场': 'Market',
  '记忆': 'Memory',
  '设置': 'Settings',
  '工作台': 'Workbench',
  'AI 工作台': 'AI Workbench',
  '图像生成': 'Image Generation',
  '视频生成': 'Video Generation',
  '音视频转写': 'Transcribe',
  '记忆与知识库': 'Memory & Knowledge',

  /* 通用按钮与标签 */
  '发送': 'Send',
  '刷新': 'Refresh',
  '搜索': 'Search',
  '扫描': 'Scan',
  '复制': 'Copy',
  '清除': 'Clear',
  '验证': 'Verify',
  '应用': 'Apply',
  '收起': 'Collapse',
  '保存设置': 'Save settings',
  '恢复默认': 'Reset',
  '添加目录': 'Add folder',
  '+ 添加目录': '+ Add folder',
  '打开目录': 'Open folder',
  '重新探测': 'Re-probe',
  '全部': 'All',
  '名称': 'Name',
  '类型': 'Type',
  '格式': 'Format',
  '量化': 'Quant',
  '大小': 'Size',
  '参数': 'Params',
  '宽': 'Width',
  '高': 'Height',
  '步数': 'Steps',
  '帧数': 'Frames',
  '种子': 'Seed',
  '温度': 'Temperature',
  '模式': 'Mode',
  '引擎': 'Engine',
  '模型': 'Model',
  '文件': 'File',
  '提示词': 'Prompt',
  '账号': 'Account',
  '关于': 'About',
  '更新': 'Updates',
  '隐私政策': 'Privacy Policy',
  '检查更新': 'Check for updates',
  '更新源地址': 'Update source URL',
  '还没检查过。': 'Not checked yet.',
  '界面语言': 'Interface language',
  '切换后界面会重新加载一次。': 'The interface reloads after switching.',
  '配置一个更新源（返回 latest.json 的网址），就能手动检查新版本。自动更新推送目前还没有，这一步是「检查 + 给下载链接」。':
    'Set an update source (a URL returning latest.json) to check for new versions manually. Automatic push updates are not built yet — this step is check + download link.',
  '语言': 'Language',
  '启动': 'Startup',
  '打开时恢复上次的对话和模型': 'Restore last conversation and model on startup',
  '勾上后，每次启动会直接打开上次的聊天记录，并选中上次用的模型。':
    'When enabled, the app opens your last conversation and reselects the model you used.',
  '思考过程': 'Thinking',
  '显示模型的思考过程': 'Show model thinking',
  '推理型模型（如 Qwythos、带 think 的模型）回答前会先"思考"，勾上后会显示这段思考，不勾就只显示最终答案。':
    'Reasoning models (e.g. Qwythos, models with "think") think before answering. Enable to show the thinking; disable to show only the final answer.',
  '排序': 'Sort',
  '硬件': 'Hardware',
  '下载源': 'Source',

  /* 对话页 */
  '＋ 新对话': '+ New chat',
  '搜索对话': 'Search chats',
  '还没有对话': 'No chats yet',
  '今天': 'Today',
  '昨天': 'Yesterday',
  '更早': 'Earlier',
  '还没有保存的对话': 'No saved chats',
  '历史对话': 'History',
  '模型来源': 'Provider',
  '上下文上限': 'Context cap',
  '留空 = 不限制': 'Blank = no limit',
  '留空则用模型自身上限': 'Blank uses the model cap',
  '历史会全部发送，上限由模型自己决定。': 'Full history is sent; the model decides the limit.',
  '系统提示词': 'System prompt',
  '负面提示词': 'Negative prompt',
  '停止序列': 'Stop sequences',
  '每行一个': 'One per line',
  '模型驻留': 'Keep-alive',
  '仅 Ollama': 'Ollama only',
  '回复完就释放': 'Unload after reply',
  '5 分钟': '5 min',
  '30 分钟': '30 min',
  '1 小时': '1 hour',
  '一直留着': 'Keep loaded',
  '取用记忆': 'Use memory',
  '翻知识库': 'Search knowledge',
  '翻历史对话': 'Search history',
  '工具调用': 'Tools',
  '允许模型调用工具': 'Allow the model to call tools',
  '模型能读文件、写文件、执行命令、列目录、检索知识库。读写/执行需要开启「完全访问」。':
    'The model can read/write files, run commands, list directories, and search the knowledge base. File/command access requires Full Access.',
  '清空对话': 'Clear chat',
  '模型驻留 ': 'Keep-alive',
  '附件': 'Attach',
  '移除附件': 'Remove attachment',
  '调模型参数': 'Model params',
  '带一个文件让它读': 'Attach a file to read',
  '选一个模型，开始对话。本地和云端的模型可以混着用。':
    'Pick a model to start. Local and cloud models can be mixed.',
  '输入消息，Enter 发送，Shift+Enter 换行':
    'Type a message. Enter to send, Shift+Enter for newline.',
  '可选，比如「用中文回答，简洁一点」': 'Optional, e.g. "Answer in English, briefly"',
  '遇到这些词就停下，比如 用户:': 'Stop when these appear, e.g. "User:"',
  '输出开始复读就往上调': 'Raise it if output starts repeating',
  '显存占用': 'VRAM usage',
  '显存 —': 'VRAM —',

  /* 图像 */
  '生成图像': 'Generate',
  '生成的图会出现在这里': 'Generated images appear here',
  '模型（Checkpoint）': 'Model (Checkpoint)',
  'ComfyUI（本地）': 'ComfyUI (local)',
  '-1 表示随机': '-1 for random',

  /* 视频 */
  '文生视频': 'Text to video',
  '图生视频': 'Image to video',
  '开始生成': 'Start',
  '参照图': 'Reference frame',
  '选图': 'Pick image',
  '还没选': 'None selected',
  '模型（UNET）': 'Model (UNET)',
  'ComfyUI + Wan（本地）': 'ComfyUI + Wan (local)',
  '生成的视频会出现在这里': 'Generated videos appear here',
  '6GB 显存建议 480×832 / 81 帧以内，否则容易爆显存。':
    'With 6GB VRAM, stay within 480×832 / 81 frames.',

  /* 转写 */
  '开始转写': 'Start',
  '等待文件': 'Waiting for file',
  '选文件': 'Pick file',
  '导出 txt': 'Export txt',
  '自动识别': 'Auto detect',
  '中文': 'Chinese',
  '英语': 'English',
  '日语': 'Japanese',
  '韩语': 'Korean',
  'FunASR（本地）': 'FunASR (local)',
  'OpenAI 兼容 /audio/transcriptions': 'OpenAI-compatible /audio/transcriptions',
  '选择音视频文件': 'Choose an audio/video file',
  '转写结果会显示在这里，可以直接编辑': 'Transcript appears here, editable',
  '支持 mp4 / mkv / mp3 / wav / m4a 等，FunASR 内部会自动抽音轨。':
    'Supports mp4 / mkv / mp3 / wav / m4a. FunASR extracts the audio track automatically.',

  /* 模型库 */
  '还没扫描': 'Not scanned yet',
  '文本': 'Text',
  '音频': 'Audio',
  '组件': 'Component',
  '按名字筛选': 'Filter by name',

  /* 市场 */
  '最佳匹配': 'Best match',
  '最多点赞': 'Most liked',
  '最多下载': 'Most downloaded',
  '最近更新': 'Recently updated',
  '只看跑得动的': 'Only runs-here',
  '检测中…': 'Detecting…',
  '打开模型目录': 'Open model folder',
  '搜一个模型。左边可以按格式、硬件和排序筛选。':
    'Search a model. Filter by format, hardware, or sort on the left.',
  '推荐的热门模型': 'Recommended popular models',
  '正在加载推荐模型…': 'Loading recommended models…',
  '左侧选一个仓库看详情': 'Pick a repo on the left',
  '搜索模型，例如 qwen3 gguf、wan 2.1、gemma': 'Search models, e.g. qwen3 gguf, wan 2.1, gemma',

  /* 记忆页 */
  '导入文件': 'Import files',
  '还没有导入文档': 'No documents yet',
  '召回测试': 'Recall test',
  '检索': 'Search',
  '例如：这个项目的采样率是多少': 'e.g. What is the sample rate of this project?',
  '打个问题，看看能从知识库里翻出什么。这一步能判断导入的东西是否被正确切分。':
    'Ask something to see what the knowledge base returns. Useful to check whether imports were split correctly.',
  '导入 txt / md / csv / json / 代码 / PDF / Word 文件。导入后对话时自动检索相关内容，让它"记得"你给的东西。':
    'Import txt / md / csv / json / code / PDF / Word files. Relevant parts are retrieved automatically during chat.',

  /* 设置 */
  '本地服务地址': 'Local endpoints',
  '云端服务': 'Cloud services',
  '模型目录': 'Model folder',
  '存储位置': 'Storage',
  '整体迁移到新目录': 'Move everything',
  '打开配置文件位置': 'Open config folder',
  '+ 添加云端服务': '+ Add cloud service',
  '填任意 OpenAI 兼容接口。留空就不显示。': 'Any OpenAI-compatible endpoint. Leave blank to hide.',
  '扫描这些目录下的 gguf / safetensors / onnx / pt 等模型文件。':
    'Scans these folders for gguf / safetensors / onnx / pt files.',
  '每一项都能单独改，改完立刻生效并记住。整个文件夹搬到别的盘也能用。':
    'Each item can be changed separately. Takes effect immediately. The whole folder can move to another drive.',
  'LM Studio / OpenAI 兼容': 'LM Studio / OpenAI-compatible',
  '未登录': 'Signed out',
  '去获取 Token': 'Get a token',
  '自定义地址…': 'Custom URL…',
  '镜像 hf-mirror.com（推荐）': 'Mirror hf-mirror.com (recommended)',
  '官方 huggingface.co': 'Official huggingface.co',
  'https://你的镜像地址': 'https://your-mirror.example',
  '国内直连官方站很慢，默认走镜像。有代理时可以切回官方，或者填自己的镜像。':
    'Direct access to the official site is slow in China; the mirror is the default. Switch back with a proxy, or enter your own.',
  '本地优先的 AI 工具聚合器。模型、对话记录、知识库都存放在你自己的硬盘上，不上传、不经过任何服务器（除非你主动配置云端接口）。':
    'Local-first AI aggregator. Models, chats, and knowledge stay on your own disk. Nothing is uploaded unless you configure a cloud endpoint.',
  'HuggingFace 上有些模型标了 gated，要先登录并同意使用协议才能下载。填一个 Access Token 即可，不用给密码。':
    'Some models on HuggingFace are gated: sign in and accept the terms first. An Access Token is enough — no password needed.'
};

/* 记录每个节点的原始文本，保证能还原 */
const _origText = new WeakMap();
const _origAttr = new WeakMap();

function applyLang(lang) {
  const map = lang === 'en' ? I18N_EN : null;

  // 文本节点
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
  let node;
  while ((node = walker.nextNode())) {
    if (!_origText.has(node)) _origText.set(node, node.nodeValue);
    const orig = _origText.get(node);
    const key = orig.trim();

    if (map && key && Object.prototype.hasOwnProperty.call(I18N_EN, key)) {
      node.nodeValue = orig.replace(key, I18N_EN[key]);
    } else {
      node.nodeValue = orig;
    }
  }

  // placeholder / title
  document.querySelectorAll('[placeholder],[title]').forEach((el) => {
    if (!_origAttr.has(el)) _origAttr.set(el, {});
    const store = _origAttr.get(el);

    ['placeholder', 'title'].forEach((attr) => {
      if (!el.hasAttribute(attr) && store[attr] === undefined) return;
      if (store[attr] === undefined) store[attr] = el.getAttribute(attr);
      const orig = store[attr];
      if (orig == null) return;
      const key = orig.trim();

      if (map && key && Object.prototype.hasOwnProperty.call(I18N_EN, key)) {
        el.setAttribute(attr, I18N_EN[key]);
      } else {
        el.setAttribute(attr, orig);
      }
    });
  });

  window.__lang = lang;
  document.title = lang === 'en' ? 'AI Workbench' : 'AI 工作台';
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
}

/** 运行时的短提示（toast 之类）用它翻译 */
function t(zh) {
  if (window.__lang === 'en' && Object.prototype.hasOwnProperty.call(I18N_EN, zh)) {
    return I18N_EN[zh];
  }
  return zh;
}

window.i18n = { applyLang, t };
