# 帮我看看 (Look For Me)

**作者 / 署名：`jiaxiang666`** · 基于 [`T-Markus-Liang/dsh-webmcp`](https://github.com/T-Markus-Liang/dsh-webmcp) 策略构建的独立 Chrome / Edge（Manifest V3）浏览器扩展。无需运行本地 Node/Playwright 进程，直接在当前浏览器标签页中发现并调用网站暴露的 W3C WebMCP 工具，并配合独立可配置的 DeepSeek API 生成回答与支持多轮追问。

> 直接使用：前往 [Releases](https://github.com/jiaxiang666/look-for-me-/releases) 下载最新 `look-for-me-v1.0.0.zip` 解压加载即可。

## 核心特性

1. **完整移植 `dsh-webmcp` 策略**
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

1. 从 [Releases](https://github.com/jiaxiang666/look-for-me-/releases) 下载 `look-for-me-v1.0.0.zip` 并解压（或直接克隆本仓库）。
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
