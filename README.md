# 帮我看看 (Look For Me)

**作者 / 署名：`jiaxiang666`** · 基于 [`T-Markus-Liang/dsh-webmcp`](https://github.com/T-Markus-Liang/dsh-webmcp) 策略构建的独立 Chrome / Edge（Manifest V3）浏览器扩展。无需运行本地 Node/Playwright 进程，直接在当前浏览器标签页中发现并调用网站暴露的 W3C WebMCP 工具，并配合独立可配置的 DeepSeek API 生成回答与支持多轮追问。

> 直接使用：前往 [Releases](https://github.com/jiaxiang666/look-for-me-/releases) 下载最新 `look-for-me-v1.2.0.zip` 解压加载即可。

## 核心特性

1. **智能提问栏与图片输入（v1.2.0 新增）**
   - **动态发送按钮**：输入问题或附带图片后自动隐藏「一键帮我看看」，将「发送问题」放大为主按钮。
   - **内联界面操作开关**：在提问栏与对话窗底部直接勾选「允许直接操作界面」，随时切换只读解答与页面交互模式。
   - **图片粘贴 / 拖拽 / 截屏**：支持 `Ctrl+V` 粘贴图片、拖拽图片、选图或一键截取当前网页；自动检测模型视觉能力（DeepSeek 官方 `deepseek-chat` / `deepseek-reasoner` 为纯文本模型，发送图片时需配合支持视觉的 OpenAI 兼容模型与 Base URL）。
   - **对话自动保存**：基于 `chrome.storage.local` 自动持久化各页面会话，刷新或重开页面自动恢复上下文，支持点击 `🕒` 切换/管理历史记录。

2. **直接操作任意网页界面（无需 WebMCP，v1.1.0 新增）**
   - 即使目标网站未实现 W3C WebMCP 协议，也可通过内置 DOM 自动化工具链直接交互：
     - `page_inspect_ui`：扫描页面可交互元素（按钮、链接、输入框、代码编辑器、下拉框等，自动忽略扩展自身 UI 并掩码密码框）。
     - `page_click` / `page_fill` / `page_select` / `page_scroll` / `page_press_key`：支持点击（带高亮提示）、React/Vue 原生输入、Monaco / CodeMirror / `contenteditable` 填写、下拉选项切换、页面滚动与键盘快捷键。
   - **敏感操作拦截**：点击「删除 / 支付 / 注销」等敏感按钮时自动触发人工确认弹窗。

2. **完整移植 `dsh-webmcp` 策略**
   - **5 层 WebMCP 探测**：按优先级扫描 `navigator.modelContext`、`document.modelContext`、`window.webmcp`、`form[data-webmcp-tool]` 与 `/.well-known/webmcp` / `/.well-known/mcp.json`。
   - **页面内真实调用**：支持 `execute`、函数工具、`executeToolByName`、`window.webmcp.callTool` 与声明式表单提交，并自动检测缺失必填参数（`argsWarning`）。
   - **破坏性操作确认闸**：工具标注 `annotations.destructiveHint: true` 时，由扩展宿主侧强制拦截并在对话窗中弹出「允许执行 / 拒绝」确认卡片。
   - **结构化保留截断**：工具返回值超过 `maxResultChars` 时优先裁剪长文本字段（保留结构字段），仍超限则封装为 `{ truncated, totalBytes, preview, hint }`。
   - **Agent 就绪度与漂移感知**：计算站点工具 `readiness.score`，并在工具列表变化时记录 `drift`。
   - **普通网站正文降级**：目标页面未暴露 WebMCP 工具时，自动提取页面可视正文、标题结构与用户选区作为上下文作答。

2. **独立 DeepSeek API 配置**
   - 支持配置 `API Key`、`Base URL`（兼容 OpenAI 格式）、模型（`deepseek-chat`、`deepseek-reasoner` 或自定义名称）、附加系统提示词及最大工具步数。
   - 支持流式输出、思考过程（`reasoning_content`）折叠展示与「测试连接」。

3. **悬浮交互体验**
   - **可拖拽悬浮按钮**：页面右下角「帮我看看」胶囊按钮，可自由拖动位置并记忆。
   - **轻量输入气泡**：点击悬浮按钮先弹出提问气泡，既可直接输入具体问题，也可点击「一键帮我看看」立即分析当前页（自动附带页面选区文字）。
   - **可调整大小对话框**：提交问题后展开支持拖拽移动与边缘/角落拖拽调整大小（及 紧凑/标准/宽屏 一键切换）的对话窗，支持查看已发现工具、工具调用轨迹与多轮追问。

## 安装与使用（Chrome / Edge）

1. 从 [Releases](https://github.com/jiaxiang666/look-for-me-/releases) 下载 `look-for-me-v1.2.0.zip` 并解压（或直接克隆本仓库）。
2. 打开 `chrome://extensions/`（或 Edge 的 `edge://extensions/`）。
3. 打开右上角 **开发者模式（Developer mode）**。
4. 点击 **加载已解压的扩展程序（Load unpacked）**，选择解压后的目录。
5. 点击浏览器工具栏的「帮我看看（jiaxiang666）」图标（或悬浮窗右上角齿轮图标），填入你的 DeepSeek API Key 并保存（可点击「测试连接」验证）。
6. 点击扩展弹窗中的 **「打开测试页」**（加载内置 `demo/webmcp-demo.html`），即可在真实网页环境中测试 WebMCP 工具发现、调用与破坏性确认闸。

## 开发检查与单元测试

项目零构建、零第三方运行时依赖，可直接使用 Node.js（v20+ / v22）运行校验与测试：

```bash
npm run check
npm test
```

## 致谢与开源协议

- 本项目基于 [MIT License](LICENSE) 开源（`Copyright (c) 2026 jiaxiang666`）。
- W3C WebMCP 5 层探测、调用、破坏性确认闸及结构化截断策略移植自 [T-Markus-Liang/dsh-webmcp](https://github.com/T-Markus-Liang/dsh-webmcp)（MIT License）。
