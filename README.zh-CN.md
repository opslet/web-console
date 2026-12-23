<p align="center">
  <img src="https://raw.githubusercontent.com/opslet/.github/main/assets/opslet-icon.svg" alt="opslet" width="72" height="72" />
</p>

<h1 align="center">web-console</h1>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

`opslet` 单文件多节点运维 Web 控制台，基于 Vue 3 + TypeScript + Vite 构建，将全部资源内联打包为单个独立 HTML 文件（`dist/opslet-console.html`），无需后端服务即可直接在浏览器中管理多台正向直连的 `opslet` 受控端，也支持通过 MQTT Broker 的 WebSocket 端口（`ws://`/`wss://`）连接 `mqtt` 模式受控端。

## 核心特性

- **单文件部署与本地可用**：线协议编解码、`HMAC-SHA256` / `HKDF` 鉴权、可选 RFC 8439 `ChaCha20-Poly1305` / `ChaCha20` 载荷加密与流式 SHA-256 均为纯 TypeScript 实现，不依赖 `window.crypto.subtle`，可直接通过 `file://` 本地打开或在内网明文 `http://` 下访问。
- **多节点管理与配置导入导出**：支持节点分组、搜索筛选、同分组重复节点校验、RTT 延迟色标（`<80ms` / `<250ms` / `>=250ms`）、明暗主题、中英文切换（默认英文，自动识别简体中文浏览器）、节点表单内置「测试连接」与随机 Token 生成，以及 `opslet-nodes.json` 导出与导入（支持 **合并** 与 **替换** 两种模式及冲突去重确认，上限 `500` 个节点，默认脱敏不包含 Token 与 MQTT 密码）。
- **三大功能面板**：
  - **命令终端**：支持可编辑 `CWD`（含自动跟踪 `cd` 与远程目录选择）、环境变量、ANSI 彩色输出、常用命令片段（Snippets）、单行（`Enter`，`100` 条历史）与多行脚本（`Ctrl+Enter` / `Cmd+Enter`）、交互输入 Stdin、强杀进程树，以及多节点并行批量执行；页面渲染最近 `512 KiB` 日志，后台保留完整缓存（单条上限 `16 MiB`、全局 `64 MiB`）供 `.log` 下载。
  - **文件传输**：支持拖拽/选择上传（相对路径自动拼接 `cwd`，可选 `mode` 与覆盖开关）与指定路径流式下载（支持手动输入或通过远程路径选择器浏览，需受控端开启 `exec`）；HTTP、WS 与 MQTT 通道均支持逐段 SHA-256 校验与断线断点续传（HTTP 上传走 `/v1/file/upload` 分段提交，HTTP 下载遇 `413` 时自动切换 `Range` 分片拉取）；支持 File System Access API 的浏览器可将大文件边接收边写入本地磁盘，不支持时自动降级为内存缓冲（单文件上限 `256 MiB`）。
  - **节点概览**：展示节点元信息、传输通道、RTT、能力标签（`caps`）与运行限额（`limits`），支持测速与刷新节点信息。

## 快速上手

1. 直接访问在线版 `https://opslet.github.io/web-console/`（适合连接 `https://`/`wss://` 或本机 `localhost` 受控端）；若用于内网明文 `http://`/`ws://` 环境，可从 GitHub Releases 下载 `opslet-console.html`，或本地运行 `npm run build` 生成 `dist/opslet-console.html` 后直接在浏览器中打开。首次打开且尚未配置节点时，会自动展示内置的 MQTT 优先快速引导页，支持一键复制安装命令与一键预填表单。
2. 通过引导页、左侧节点列表或 `#add` 预填链接新增节点：填入受控端地址（如 `http://127.0.0.1:8380`，输入裸 `host:port` 会自动补全协议）与 Token；若连接 MQTT 受控端，将传输偏好选为 `mqtt`，填入 Broker 的 `ws://`/`wss://` 地址（如 `ws://127.0.0.1:9001/mqtt`）、目标节点 `node_id` 与可选前缀/用户名/密码。保存前可先点击 **测试连接** 验证配置。
3. 点击连接后，即可在 **命令终端**、**文件传输**、**节点概览** 三个面板中管理节点。

### 示例：通过在线版 + 公共 MQTT 快速体验

如果希望在不自建服务端、不配置证书的前提下跨双端 NAT 快速体验在线控制台，可配合 EMQX 公共测试 Broker 使用（也可以直接打开 `https://opslet.github.io/web-console/`，使用空状态内置的快速引导卡片）：

1. 通过一键安装脚本安装并启动 `opslet` 受控端。命令会自动生成随机 Token 并在末尾打印，同时输出一条带预填参数的 Web 控制台链接（链接中不含 Token）：

   **Linux**

   ```sh
   PREFIX="opslet-demo-$(openssl rand -hex 4)"
   curl -fsSL https://github.com/opslet/opslet/releases/latest/download/install.sh \
     | sudo sh -s -- \
       --id demo-node \
       --mqtt mqtts://broker.emqx.io:8883 \
       --mqtt-prefix "$PREFIX" \
       --encrypt \
     && printf '\nWeb 控制台预填链接：\nhttps://opslet.github.io/web-console/#add?transport=mqtt&endpoint=wss://broker.emqx.io:8084/mqtt&node=demo-node&prefix=%s&encrypt=1&name=demo-node\n' "$PREFIX"
   ```

   **OpenWrt**（需固件支持 HTTPS，即 `libustream` + `ca-bundle`；极简固件请使用 `--archive` 离线安装）

   ```sh
   PREFIX="opslet-demo-$(dd if=/dev/urandom bs=4 count=1 2>/dev/null | hexdump -ve '1/1 "%02x"')"
   uclient-fetch -qO- https://github.com/opslet/opslet/releases/latest/download/install.sh \
     | sh -s -- \
       --id demo-node \
       --mqtt mqtts://broker.emqx.io:8883 \
       --mqtt-prefix "$PREFIX" \
       --encrypt \
     && printf '\nWeb 控制台预填链接：\nhttps://opslet.github.io/web-console/#add?transport=mqtt&endpoint=wss://broker.emqx.io:8084/mqtt&node=demo-node&prefix=%s&encrypt=1&name=demo-node\n' "$PREFIX"
   ```

   **Windows**（管理员权限 PowerShell）

   ```powershell
   $env:OPSLET_NODE_ID = 'demo-node'
   $env:OPSLET_MQTT = 'mqtts://broker.emqx.io:8883'
   $env:OPSLET_MQTT_PREFIX = "opslet-demo-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
   $env:OPSLET_ENCRYPT = 'true'
   irm https://github.com/opslet/opslet/releases/latest/download/install.ps1 | iex
   Write-Host "`nWeb 控制台预填链接："
   Write-Host "https://opslet.github.io/web-console/#add?transport=mqtt&endpoint=wss://broker.emqx.io:8084/mqtt&node=demo-node&prefix=${env:OPSLET_MQTT_PREFIX}&encrypt=1&name=demo-node"
   ```

2. 在浏览器中打开第 1 步输出的预填链接，页面会自动弹出「添加节点」表单并预填好 MQTT Broker、`node_id`、Topic 前缀、载荷加密开关与节点名称。粘贴第 1 步输出的随机 **Token**，点击 **保存** 并连接。
3. 连接成功后，即可使用 **命令终端**、**文件传输** 与 **节点概览** 面板。体验结束后可通过安装脚本的卸载清理或配置更新模式移除试玩节点，或切换至自建 Mosquitto / EMQX（各平台命令见 `opslet` 仓库 README；切换 Broker 时会保留 `encrypt = true`，如需关闭请追加 `--no-encrypt` / `-NoEncrypt`）。

> **关于公共 MQTT Broker 的安全说明**
>
> - **链路、认证与载荷加密**：默认使用 `mqtts://`（8883）与 `wss://`（8084）传输加密，内置全协议 AK/SK（`HMAC-SHA256`）双向认证与防重放，并默认开启可选端到端载荷加密（`--encrypt`，RFC 8439 `ChaCha20-Poly1305`，隐藏命令、输出、文件载荷与 MQTT `status`/LWT 内容）；配合随机 `--mqtt-prefix` 及 `client_id` 前缀隔离，共享 Broker 上的其他用户无法撞车或注入命令。
> - **适用边界**：`broker.emqx.io` 为公开共享测试服务且无 ACL 隔离，Broker 端仍可见连接来源、Topic（含前缀与 `node_id`）、消息时序与包大小等传输元数据。**仅限快速体验，切勿用于生产环境或传输敏感数据**；生产使用请切换为自建 Mosquitto / EMQX 或私有云 MQTT。

### URL Hash 节点预填（`#add`）

在线托管版与离线单文件 `opslet-console.html` 均支持通过 URL Hash 预填「添加节点」表单（便于安装脚本输出、内部平台跳转或书签直达）：

```text
https://opslet.github.io/web-console/#add?transport=mqtt&endpoint=wss://broker.emqx.io:8084/mqtt&node=demo-node&prefix=opslet-demo-1234abcd&encrypt=1&name=demo-node
```

| 参数 | 必填 | 说明 |
| :--- | :---: | :--- |
| `endpoint` | 是 | 直连受控端 HTTP/WS 地址，或 MQTT Broker WebSocket 地址 |
| `transport` | 否 | `auto`、`ws`、`http` 或 `mqtt`（省略时若提供 `node` 默认 `mqtt`，否则 `auto`） |
| `name`、`group` | 否 | 节点显示名称与分组名称 |
| `node`、`prefix`、`user`、`pass` | 否 | 仅 MQTT 模式生效：目标 `node_id`、Topic 前缀、Broker 用户名与密码 |
| `token` | 否 | 受控端预共享 Token |
| `encrypt` | 否 | 可选载荷加密开关（`1`/`true` 或 `0`/`false`；省略或留空默认 `false`） |

页面解析完成后会立即通过 `history.replaceState` 清除 URL Hash，并打开表单等待用户确认（不会自动保存）。虽然支持解析 `token` 与 `pass`，但不建议在共享链接或浏览器历史记录中携带密钥。

## 连接与重连机制

- **协议自适应（`auto`）**：优先尝试 WebSocket（建连超时 `min(timeoutMs, 8s)`、带内 2 步鉴权握手超时 `min(timeoutMs, 5s)`）；非鉴权错误自动回退到 HTTP `POST /v1/rpc`。也可显式锁定 `ws`、`http` 或 `mqtt`。
- **心跳与重连**：已连接节点每 `25s` 发送一次 `sys.ping`（超时 `8s`）。WS 通道遇到非手动关闭或连续 `2` 次心跳失败时按指数退避（`1s..30s`）最多自动重连 `8` 次；遇到鉴权失败（`4401` / `UNAUTHORIZED`）立即停止重连并标记 `error`；HTTP 通道连续 `2` 次心跳失败直接标记 `error`（不自动重连）。
- **MQTT 连接与自愈**：内置 MQTT 3.1.1 over WebSocket 协议栈，自动生成独立 `ctrl_id` 并执行 2 步鉴权握手；运行期收到验签通过的 `AUTH_RESET` 时自动中止挂起流并重握手。编辑已连接节点的地址、Token、传输偏好或加密开关会自动断开旧连接。

## 使用注意事项

- **支持正向直连与 MQTT Broker（WebSocket）**：可直接连接受控端正向 HTTP/WS 端口，也可通过 Broker 的 WebSocket 监听端口（如 Mosquitto `listener 9001` 配 `protocol websockets`，默认路径 `/mqtt`）直连 `mqtt` 模式受控端；不支持反向 `ConsoleHub`。每次连接会生成独立 `ctrl_id`，可与其他控制端并发管理同一节点。
- **凭证存储脱敏**：`mqttPassword` 与 `token` 默认仅驻留当前会话内存，不写入 `localStorage`；仅当手动勾选“记住 Token”时才写入持久化存储，导出 JSON 默认不包含密钥，导入节点也会默认关闭记住开关。
- **CORS 与跨源限制**：跨源访问受控端 HTTP 接口时，受控端需启用 `OPSLET_ENABLE_CORS=ON` 并通过 `--cors-origin` 放行浏览器来源（使用 GitHub Pages 在线版时放行 `https://opslet.github.io`，注意 Origin 不包含 `/web-console` 子路径）；直连 MQTT Broker 的 WebSocket 端口时同样需允许跨源。
- **TLS 证书与混合内容**：由浏览器接管 HTTPS/WSS 证书校验，前端无法配置自定义 CA 或跳过校验（自签名证书需先在浏览器访问目标地址手动信任或导入系统根证书）；HTTPS 页面下无法访问明文 `http://` 或 `ws://` 地址，生产环境请统一使用 `https://` / `wss://`。
- **在线托管版（GitHub Pages）**：`https://opslet.github.io/web-console/` 强制使用 HTTPS，无法连接非本机明文 `http://`/`ws://` 受控端（此类场景请使用离线单文件 `opslet-console.html`）。此外，`https://opslet.github.io` 域名下的各项目子站点共享同一 Origin 与 `localStorage`，在线版不建议对敏感 Token 勾选“记住 Token”。
- **大文件下载与远程目录浏览**：支持 File System Access API 的浏览器（如 HTTPS 或 `localhost` 下的 Chrome / Edge）可将大文件边接收边写入本地磁盘，不受 `256 MiB` 内存上限限制；不支持该 API 的浏览器会降级为内存组装 `Blob`（单文件上限 `256 MiB`），超大文件传输建议使用 `opsctl` 或 SDK。`CWD` 与文件传输中的远程目录/文件浏览依赖受控端 `exec` 能力；当受控端禁用 `exec` 时，可手动输入远程路径。

## 源码构建与开发

需 Node.js `>= 20` 与 `npm`（运行 `npm test` 需 Node.js `>= 22.18` / `>= 23.6` 原生 TypeScript 支持；`22.6–22.17` 需 `--experimental-strip-types`）：

```bash
npm install
npm run dev         # 启动 Vite 开发服务器
npm run typecheck   # vue-tsc --noEmit 类型检查
npm test            # 运行内置 TypeScript 单元测试
npm run build       # 构建单文件产物 -> dist/opslet-console.html
```

## 目录结构

```text
.
├── src/
│   ├── App.vue
│   ├── client/      # NodeConnection、SignedHttpClient、MqttChannel、流式文件续传与 FileSink
│   ├── components/  # 侧边栏、空状态引导、节点/导入导出/路径选择弹窗、命令终端、片段栏、文件传输与节点概览
│   ├── i18n/        # 零依赖中英文多语言词条与语言切换
│   ├── proto/       # 纯 TS 线协议、安全层、ChaCha20-Poly1305、MQTT-over-WS 协议栈与流式 SHA-256
│   ├── stores/      # 多节点状态、连接、配置导入导出、命令片段、命令执行与文件传输模块
│   ├── styles/
│   └── utils/       # 格式化、ANSI 渲染、#add URL Hash 预填与浏览器文件下载辅助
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
