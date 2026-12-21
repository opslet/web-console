<p align="center">
  <img src="https://raw.githubusercontent.com/opslet/.github/main/assets/opslet-icon.svg" alt="opslet" width="72" height="72" />
</p>

<h1 align="center">web-console</h1>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

`opslet` 单文件多节点运维 Web 控制台，基于 Vue 3 + TypeScript + Vite 构建，将全部资源内联打包为单个独立 HTML 文件（`dist/opslet-console.html`），无需后端服务即可直接在浏览器中管理多台正向直连的 `opslet` 受控端，也支持通过 MQTT Broker 的 WebSocket 端口（`ws://`/`wss://`）连接 `mqtt` 模式受控端。

## 核心特性

- **单文件部署与本地可用**：线协议编解码、`HMAC-SHA256` / `HKDF` 鉴权与流式 SHA-256 均为纯 TypeScript 实现，不依赖 `window.crypto.subtle`，可直接通过 `file://` 本地打开或在内网明文 `http://` 下访问。
- **多节点管理与配置导入导出**：支持节点分组、搜索筛选、RTT 延迟色标（`<80ms` / `<250ms` / `>=250ms`）、明暗主题切换，以及 `opslet-nodes.json` 导出与导入（支持 **合并** 与 **替换** 两种模式，上限 `500` 个节点，默认脱敏不包含 Token 与 MQTT 密码）。
- **三大功能面板**：
  - **命令终端**：支持可编辑 `CWD` 与自动跟踪 `cd` 目录、环境变量、单行（`Enter`，`100` 条历史）与多行脚本（`Ctrl+Enter` / `Cmd+Enter`）、交互输入 Stdin、强杀进程树，以及多节点并行批量执行；页面渲染最近 `512 KiB` 日志，后台保留完整缓存（单条上限 `16 MiB`、全局 `64 MiB`）供 `.log` 下载。
  - **文件传输**：支持拖拽/选择上传（相对路径自动拼接 `cwd`，可选 `mode` 与覆盖开关）与指定路径流式下载；HTTP、WS 与 MQTT 通道均支持逐段 SHA-256 校验与断线断点续传（HTTP 上传走 `/v1/file/upload` 分段提交，HTTP 下载遇 `413` 时自动切换 `Range` 分片拉取）；支持 File System Access API 的浏览器可将大文件边接收边写入本地磁盘，不支持时自动降级为内存缓冲（单文件上限 `256 MiB`）。
  - **节点概览**：展示节点元信息、传输通道、RTT、能力标签（`caps`）与运行限额（`limits`），支持测速与刷新节点信息。

## 环境要求

- Node.js `>= 20`（运行 `npm test` 需 Node.js `>= 22.18` / `>= 23.6` 原生 TypeScript 支持；`22.6–22.17` 需 `--experimental-strip-types`）
- `npm`

## 开发、测试与构建

```bash
npm install
npm run dev         # 启动 Vite 开发服务器
npm run typecheck   # vue-tsc --noEmit 类型检查
npm test            # 运行内置 TypeScript 单元测试
npm run build       # 构建单文件产物 -> dist/opslet-console.html
```

## 快速上手

1. 直接访问在线版 `https://opslet.github.io/web-console/`（适合连接 `https://`/`wss://` 或本机 `localhost` 受控端）；若用于内网明文 `http://`/`ws://` 环境，可从 GitHub Releases 下载 `opslet-console.html`，或本地运行 `npm run build` 生成 `dist/opslet-console.html` 后直接在浏览器中打开。
2. 在左侧节点列表新增节点，填入受控端地址（如 `http://127.0.0.1:8380`，输入裸 `host:port` 会自动补全协议）与 Token；若连接 MQTT 受控端，将传输偏好选为 `mqtt`，填入 Broker 的 `ws://`/`wss://` 地址（如 `ws://127.0.0.1:9001/mqtt`）、目标节点 `node_id` 与可选前缀/用户名/密码。
3. 点击连接后，即可在 **命令终端**、**文件传输**、**节点概览** 三个面板中管理节点。

### 示例：通过在线版 + 公共 MQTT 快速体验

如果希望在不自建服务端、不配置证书的前提下快速体验在线控制台，可配合 EMQX 公共测试 Broker 使用：

1. 通过一键安装脚本安装并启动 `opslet` 受控端（会自动生成随机 Token 并在末尾打印）：

   ```sh
   # Linux / OpenWrt（POSIX sh）
   PREFIX="opslet-demo-$(openssl rand -hex 4)"
   curl -fsSL https://github.com/opslet/opslet/releases/latest/download/install.sh \
     | sudo sh -s -- \
       --id demo-node \
       --mqtt mqtts://broker.emqx.io:8883 \
       --mqtt-prefix "$PREFIX" \
     && echo "MQTT Prefix: $PREFIX"
   ```

   ```powershell
   # Windows（管理员权限 PowerShell）
   $env:OPSLET_NODE_ID = 'demo-node'
   $env:OPSLET_MQTT = 'mqtts://broker.emqx.io:8883'
   $env:OPSLET_MQTT_PREFIX = "opslet-demo-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
   irm https://github.com/opslet/opslet/releases/latest/download/install.ps1 | iex
   Write-Host "MQTT Prefix: $env:OPSLET_MQTT_PREFIX"
   ```

2. 打开 `https://opslet.github.io/web-console/`，在左侧点击添加受控节点并填写：
   - **首选传输协议**：`MQTT Broker（WebSocket MQTT 3.1.1）`
   - **MQTT Broker WebSocket 地址**：`wss://broker.emqx.io:8084/mqtt`
   - **目标节点 ID（`node_id`）**：`demo-node`
   - **Topic 前缀**：填写第 1 步输出的 `MQTT Prefix`
   - **预共享 Token**：填写第 1 步输出的随机 Token

   也可以直接在侧边栏导入以下最小配置 JSON（将 `mqttPrefix` 替换为第 1 步输出的值）：

   ```json
   {
     "version": 1,
     "nodes": [
       {
         "name": "demo-node",
         "endpoint": "wss://broker.emqx.io:8084/mqtt",
         "preferTransport": "mqtt",
         "mqttNodeId": "demo-node",
         "mqttPrefix": "opslet-demo-xxxxxxxx",
         "token": ""
       }
     ]
   }
   ```

3. 点击连接，即可使用 **命令终端**、**文件传输** 与 **节点概览** 面板。

> **公共测试环境提醒**：`broker.emqx.io` 为公开共享测试服务器，无 ACL 隔离，**切勿用于生产环境或传输敏感信息**；联调时务必使用唯一 `--mqtt-prefix` 与高强度 Token。

## 连接与重连机制

- **协议自适应（`auto`）**：优先尝试 WebSocket（建连超时 `min(timeoutMs, 8s)`、带内 2 步鉴权握手超时 `min(timeoutMs, 5s)`）；非鉴权错误自动回退到 HTTP `POST /v1/rpc`。也可显式锁定 `ws`、`http` 或 `mqtt`。
- **心跳与重连**：已连接节点每 `25s` 发送一次 `sys.ping`（超时 `8s`）。WS 通道遇到非手动关闭或连续 `2` 次心跳失败时按指数退避（`1s..30s`）最多自动重连 `8` 次；遇到鉴权失败（`4401` / `UNAUTHORIZED`）立即停止重连并标记 `error`；HTTP 通道连续 `2` 次心跳失败直接标记 `error`（不自动重连）。
- **MQTT 连接与自愈**：内置 MQTT 3.1.1 over WebSocket 协议栈，自动生成独立 `ctrl_id` 并执行 2 步鉴权握手；运行期收到验签通过的 `AUTH_RESET` 时自动中止挂起流并重握手。编辑已连接节点的地址、Token 或传输偏好会自动断开旧连接。

## 使用注意事项

- **支持正向直连与 MQTT Broker（WebSocket）**：可直接连接受控端正向 HTTP/WS 端口，也可通过 Broker 的 WebSocket 监听端口（如 Mosquitto `listener 9001` 配 `protocol websockets`，默认路径 `/mqtt`）直连 `mqtt` 模式受控端；不支持反向 `ConsoleHub`。每次连接会生成独立 `ctrl_id`，可与其他控制端并发管理同一节点。
- **凭证存储脱敏**：`mqttPassword` 与 `token` 默认仅驻留当前会话内存，不写入 `localStorage`；仅当手动勾选“记住 Token”时才写入持久化存储，导出 JSON 默认不包含密钥，导入节点也会默认关闭记住开关。
- **CORS 与跨源限制**：跨源访问受控端 HTTP 接口时，受控端需启用 `OPSLET_ENABLE_CORS=ON` 并通过 `--cors-origin` 放行浏览器来源（使用 GitHub Pages 在线版时放行 `https://opslet.github.io`，注意 Origin 不包含 `/web-console` 子路径）；直连 MQTT Broker 的 WebSocket 端口时同样需允许跨源。
- **TLS 证书与混合内容**：由浏览器接管 HTTPS/WSS 证书校验，前端无法配置自定义 CA 或跳过校验（自签名证书需先在浏览器访问目标地址手动信任或导入系统根证书）；HTTPS 页面下无法访问明文 `http://` 或 `ws://` 地址，生产环境请统一使用 `https://` / `wss://`。
- **在线托管版（GitHub Pages）**：`https://opslet.github.io/web-console/` 强制使用 HTTPS，无法连接非本机明文 `http://`/`ws://` 受控端（此类场景请使用离线单文件 `opslet-console.html`）。此外，`https://opslet.github.io` 域名下的各项目子站点共享同一 Origin 与 `localStorage`，在线版不建议对敏感 Token 勾选“记住 Token”。
- **大文件下载与目录浏览**：支持 File System Access API 的浏览器（如 HTTPS 或 `localhost` 下的 Chrome / Edge）可将大文件边接收边写入本地磁盘，不受 `256 MiB` 内存上限限制；不支持该 API 的浏览器会降级为内存组装 `Blob`（单文件上限 `256 MiB`），超大文件传输建议使用 `opsctl` 或 SDK。暂不支持远程目录列表浏览，下载需手动输入远程路径。

## 目录结构

```text
.
├── src/
│   ├── App.vue
│   ├── client/      # NodeConnection、SignedHttpClient、MqttChannel、流式文件续传与 FileSink
│   ├── components/  # 侧边栏与节点/导入导出弹窗、命令终端与批量执行面板、文件传输与节点概览
│   ├── proto/       # 纯 TS 线协议、安全层、MQTT-over-WS 协议栈与流式 SHA-256
│   ├── stores/      # 多节点状态、连接、配置导入导出、命令执行与文件传输模块
│   ├── styles/
│   └── utils/       # 字节/时间格式化与浏览器文件下载辅助
├── tests/           # 内置 TypeScript 单元测试
├── index.html
├── vite.config.ts
├── package.json
├── LICENSE
├── NOTICE
└── SECURITY.md
```

## 许可证与安全

- Copyright (C) 2026 ZhangTianJie `<ztj1993@gmail.com>`，详见 [NOTICE](NOTICE)。
- 本项目遵循 `Apache-2.0` 开源许可证，详见 [LICENSE](LICENSE)。
- 如发现安全漏洞，请勿通过公开 Issue 披露，请按 [SECURITY.md](SECURITY.md) 指引私密报告。
