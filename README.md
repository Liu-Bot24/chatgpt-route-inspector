<div align="center">

# ChatGPT Route Inspector

![Stars](https://img.shields.io/github/stars/Liu-Bot24/chatgpt-route-inspector?style=flat&label=Stars&cache=20260811) ![Forks](https://img.shields.io/github/forks/Liu-Bot24/chatgpt-route-inspector?style=flat&label=Forks&cache=20260811) ![Views 14d](https://github-stats.liu-qi.cn/api/badge/Liu-Bot24/chatgpt-route-inspector/views14d.svg?v=4) ![Clones 14d](https://github-stats.liu-qi.cn/api/badge/Liu-Bot24/chatgpt-route-inspector/clones14d.svg?v=4) ![Downloads](https://img.shields.io/github/downloads/Liu-Bot24/chatgpt-route-inspector/total?style=flat&label=Downloads&cache=20260811) ![Release](https://img.shields.io/github/v/release/Liu-Bot24/chatgpt-route-inspector?style=flat&label=Release&cache=20260811)

![ChatGPT 模型路由检测器预览](assets/promotional/chatgpt-route-inspector-1200x510-zh.png)

Languages: [简体中文](README.md) · [English](README-en.md)

</div>

## 产品介绍

ChatGPT Route Inspector 是一款适用于 Chromium 浏览器的 ChatGPT 模型路由检测扩展。它能够同时显示网页端发送的请求模型与服务器响应报告的路由模型，帮助用户核验 Pro 请求是否仍由 Pro 响应，或是否被路由到其他模型。

扩展直接读取请求与响应中可用的模型信息，不根据回答速度、写作风格、主观质量或模型自述推测结果。

本项目是独立的非官方工具，与 OpenAI 不存在隶属、授权或背书关系。

## 界面预览

以下示例展示请求模型为 `GPT 5.6 Pro`、响应路由为 `GPT 5.5 mini` 时的界面。

### Popup

<p align="center">
  <img src="docs/images/popup-zh.png" width="640" alt="ChatGPT Route Inspector 中文 Popup">
</p>

### 页面浮窗

<p align="center">
  <img src="docs/images/overlay-zh.png" width="420" alt="ChatGPT Route Inspector 中文页面浮窗">
</p>

### 路由诊断台

<p align="center">
  <img src="docs/images/dashboard-zh.png" width="100%" alt="ChatGPT Route Inspector 中文路由诊断台">
</p>

## ChatGPT 页面变化（2026.12）

- GPT 6 的实时流只在改派时出现 `resolved_model_slug`，值是实际回答的模型。`server_ste_metadata.model_slug` 和回答标签始终显示所选模型，改派了也不变。
- 已保存的会话有时保留 `resolved_model_slug`，有时不保留：5.6 Pro 的回答保留，2026-12 以来的 GPT 6 回答不保留，改派的回答也不保留。

## 扩展调整

以下规则适用于普通聊天。带 `-wm` 后缀的回答请参阅[Work 回答和 Codex 怎么核对](#work-回答和-codex-怎么核对)。

- 有 `resolved_model_slug` 时以它为准：与所选模型相同显示“服务器报告一致”，不同显示“检测到改派”。它与回答标签或 `server_ste_metadata.model_slug` 不同时，不再显示“路由字段冲突”。会话重载时，所选模型取回答标签。
- 没有 `resolved_model_slug` 时看 `server_ste_metadata.model_slug`：与请求模型不同显示“检测到改派”；相同显示“未发现改派字段”，不再显示“路由正常”。
- 会话没保存 `resolved_model_slug` 时，重载显示“未保存改派字段”；同一回答当时实时检测到改派的，显示这个实时结论，并标明“实时”和捕获时间。

## 功能

- **实时请求检测**：发送新消息后，显示本轮请求模型与响应路由。
- **自动推理标记**：响应路由为 `gpt-5-6-auto-thinking` 或 `gpt-5-5-auto-thinking` 时，单独显示“自动推理”，并保留原始模型字段。
- **会话重载检测**：刷新已有会话，读取已完成回答中可用的响应路由信息。
- **页面浮窗**：在 ChatGPT 页面直接查看结果，支持完整、极简、迷你、边缘收纳和隐藏状态。
- **路由诊断台**：查看本机记录、证据信息，并导出 Markdown 或 JSON 报告。
- **额度快照**：在诊断台查看捕获时收到的深度研究、图片生成剩余额度及重置时间（北京时间）。只读取页面已有响应，不主动查询；未捕获的数据不补算，旧记录不会被新额度覆盖。
- **PoW 难度显示**：显示原始十六进制难度值及其十进制换算结果。
- **中英文界面**：Popup、浮窗、诊断台、设置和报告均支持中文与英文。
- **本地优先**：检测记录保存在当前浏览器，不上传到第三方服务器。

## 安装

### 从 Chrome 应用商店安装

[在 Chrome 应用商店安装 ChatGPT 模型路由检测器](https://chromewebstore.google.com/detail/fbbnebcnkekjjmenncangmdhojamjcli)

### 手动安装发布包

1. 从[最新 Release](https://github.com/Liu-Bot24/chatgpt-route-inspector/releases/latest) 下载并解压 `chatgpt-route-inspector-版本号.zip`。
2. 打开 `chrome://extensions/`。
3. 开启右上角的“开发者模式”。
4. 点击“加载已解压的扩展程序”。
5. 选择解压后的扩展目录。
6. 刷新已经打开的 ChatGPT 页面。

### 从源码构建

需要 Node.js 20 或更高版本。

```powershell
npm ci
npm run build
```

构建后的扩展位于 `dist/extension`。在 `chrome://extensions/` 中选择“加载已解压的扩展程序”，然后选择该目录。

## 使用方法

实时请求与会话重载会同时自动采集，标签只切换显示，无需提前选择。两类结果独立保存；当前页面未发生对应采集时显示 `—`，历史记录仍可在诊断台查看。

### 检测新回答

1. 打开 ChatGPT 并进入目标会话。
2. 在 ChatGPT 中选择模型并发送一条消息。
3. 点击扩展图标，选择“实时请求”。
4. 在 Popup 或页面浮窗中查看“请求模型 → 响应路由”。

### 复查已有回答

1. 刷新当前 ChatGPT 会话。
2. 在 Popup 中选择“会话重载”。
3. 查看该会话中已读取到的响应路由。

### 管理页面浮窗

- 点击右上角的“极简模式”按钮，可显示请求模型、响应路由和 PoW 难度。
- 点击“迷你模式”按钮，可将浮窗贴靠到右侧边缘，仅显示响应路由值和 PoW 十进制值。
- 点击极简浮窗可恢复完整状态。
- 在迷你浮窗中，点击左侧窄边区域可将其收纳到窗口右侧；点击其余内容区域可恢复完整状态。
- 点击收纳后保留在窗口右侧的窄边条，可恢复迷你浮窗。
- 点击“隐藏浮窗”后，浮窗会从页面完全消失。
- 如需重新显示，请在扩展 Popup 中点击“显示浮窗”。

## 结果说明

| 显示内容 | 含义 |
|---|---|
| 请求模型 | ChatGPT 网页端为本轮消息发送的模型 |
| 响应路由 | 优先显示服务器报告的模型，缺少报告时可能只显示回答标签，请核对响应来源 |
| 模型标签 | 回答记录附带的模型标签，仅作为补充信息 |
| PoW 难度 | 原始十六进制值及其十进制换算结果 |

如果某项显示为 `—`，表示本轮没有读取到对应信息。扩展不会对缺失结果进行猜测。

如需使用 Chrome DevTools 进行交叉核验，请参阅 [Chrome 手工核验指南](docs/chrome-manual-verification.md)。

### Work 回答和 Codex 怎么核对

在“实时请求”里看“响应来源”。如果只有 `assistant.metadata.model_slug`，即使两边显示同名模型，也只读到了回答标签。页面还在生成时可见“等待服务器报告”。如果网页把响应交给 WebSocket 后连续 10 分钟没有本轮进度，也没收到结束信号，缺少路由信息的记录会显示“捕获超时”。

- 对带 `-wm` 后缀的普通聊天回答，`resolved_model_slug` 明确指向与所选模型不同的模型时，显示“检测到改派”。这表示报告的模型不同，不能据此判断回答质量或推理预算。
- 缺少明确改派证据时，完成后显示“无法判断”。如果会话没保存该字段，只有会话 ID 和请求 ID 都匹配，才会显示这条回答实时捕获的明确改派，并标明来源和时间。

如果你要核对的是 **Codex 自己的请求**，可在 [Codex CLI](https://developers.openai.com/codex/cli/slash-commands/) 输入 `/status` 查看当前会话的模型设置。使用 [Codex App Server](https://developers.openai.com/codex/app-server/) 的客户端还可以查看 `model/rerouted` 通知，按 `threadId` 和 `turnId` 找到对应轮次，再看原模型 `fromModel`、目标模型 `toModel` 和原因 `reason`。没有收到通知不能证明未发生改派。

扩展不会读取 Codex 会话。另开一次 Codex 请求无法验证先前的网页回答。

## 隐私与权限

完整的数据处理说明请参阅 [隐私政策](PRIVACY.md)。

扩展仅保存路由检测所需的数据，包括模型信息、PoW 难度、时间、耗时、记录来源和扩展设置，以及供重载对照的实时结果列表（会话 ID、请求 ID、模型名和判定）。每条记录另存一份字段清单（请求、响应流和会话记录中的字段名及其短取值），在诊断台“全部字段”中查看，用于排查路由变化；其中的正文、标题、链接、搜索结果、记忆、附件与文件名、设备与屏幕信息和凭据类取值一律不保存。

扩展不会保存或上传：

- 提示词和回答正文；
- Cookie、登录凭据或其他身份验证信息；
- 附件内容与文件名；
- 未经筛选的网络请求、响应或 HAR 文件。

### 浏览器权限

| 权限 | 用途 |
|---|---|
| `storage` | 在本机保存设置与检测记录 |
| `chatgpt.com` / `chat.openai.com` | 在支持的 ChatGPT 页面读取模型路由信息 |

扩展不申请 `debugger` 权限，也不监控其他网站或一般浏览器流量。

## 兼容性与限制

- 支持 Chrome 111 及更高版本，以及其他兼容 Manifest V3 的 Chromium 浏览器。
- 扩展只观察并显示信息，不会修改 ChatGPT 请求、响应、模型选择、账号权限或用量限制。
- 可显示的内容取决于 ChatGPT 网页响应中实际提供的信息；网站结构更新后，部分信息可能暂时无法读取。
- PoW 难度仅作为原始数值展示，不代表 OpenAI 官方的账号状态或风险结论。

## 开发

```powershell
npm run typecheck
npm run lint
npm test
npm run test:e2e
npm run package
```

发布包与 SHA-256 校验文件输出到 `release/`。

## 友情链接

- [LINUX DO](https://linux.do/) — 新的理想型社区

## 免责声明

本项目不隶属于 OpenAI，也未获得 OpenAI 官方认可。ChatGPT、OpenAI 及相关标识是其各自权利人的商标。扩展仅展示 ChatGPT 网页请求与响应中可读取的信息，不构成对 OpenAI 内部基础设施、计费系统或账号状态的官方证明。
