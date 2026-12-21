# AI 工作台 · AI-Workbench

本地优先的 AI 桌面工作台。模型下载、本地/云端对话、文生图、视频生成、音视频转写、知识库、工具调用、看屏幕，都收在一个 Windows 程序里。

模型、对话记录、知识库都存在你自己硬盘上，不经过任何服务器——除非你自己配了云端接口。

![对话界面](src/shots/chat.png)

## 下载

- **安装包**（Windows x64，约 92 MB）：
  [AI-Workbench-Setup-1.1.0.exe](https://github.com/3205215767/AI-Workbench/releases/download/v1.1.0/AI-Workbench-Setup-1.1.0.exe)
- **使用教程**：[TUTORIAL.md](TUTORIAL.md)
- **更新日志**：[CHANGELOG.md](CHANGELOG.md)

> 目前没有做代码签名，Windows 第一次运行可能弹「未知发布者」，点「更多信息 → 仍要运行」就行。

## 功能

### 对话

- 接 Ollama、LM Studio、任意 OpenAI 兼容云端，也能直接跑本地 GGUF（内置 llama.cpp，不用另装 Ollama）
- 流式输出，生成中随时可以停
- 推理型模型的思考过程折叠显示
- 拖文件、Ctrl+V 粘贴图片或文件：图片、文本、代码、PDF、Word

### 模型

- 模型市场：搜 hf-mirror 上的 GGUF 模型，按下载量推荐，支持断点续传
- 可选量化版本（Q4_K_M、Q8_0、F16…），按显存标绿 / 黄 / 红
- 模型库：扫描本机 gguf、safetensors、onnx、mlx、pt、pth、ckpt、sft
- 自动检测 N 卡，下载 CUDA 运行库做 GPU 加速
- 视觉模型（带 mmproj 文件）可以直接看图

### 知识库与记忆

- 导入 txt / md / csv / json / 代码 / PDF / Word，自动切块、BM25 检索，对话时自动带上相关片段
- 每轮对话落盘，可回看、载入、删除

![模型市场](src/shots/market.png)

### 工具与屏幕

- 工具调用：模型可以列目录、读文件、写文件、执行命令、搜知识库
- 看屏幕：整屏截图、框选截图，也可以每次提问自动附屏
- 权限开关：安全模式（只动自己目录）/ 完全访问（可执行命令、读写任意文件），有审计日志

### 图像 / 视频 / 转写

- 文生图
- 视频生成（本地 ComfyUI）
- 音视频转写

### 其他

- 启动时恢复上次的对话和模型
- 中英文界面切换

## 技术栈

- Electron 33 + 原生 HTML / CSS / JS（没用前端框架）
- llama.cpp（llama-server 子进程，OpenAI 兼容接口）
- electron-builder（NSIS 安装包）
- pdf-parse、jszip

## 仓库结构

```
src/
  main.js           主进程
  preload.js        预加载桥
  renderer/         界面（index.html / app.js / styles.css / i18n.js）
  tools/            转写脚本
  assets/           图标
  shots/            界面截图
```

## License

MIT
