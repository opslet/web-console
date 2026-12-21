<p align="center">
  <img src="https://raw.githubusercontent.com/opslet/.github/main/assets/opslet-icon.svg" alt="opslet" width="72" height="72" />
</p>

<h1 align="center">web-console</h1>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

Single-file multi-node Web Console for `opslet`, built with Vue 3 + TypeScript + Vite. All assets are bundled inline into a single standalone HTML file (`dist/opslet-console.html`), allowing you to manage multiple direct-connected `opslet` agents directly from a browser without a backend server, or connect to `mqtt`-mode agents via an MQTT broker's WebSocket port (`ws://`/`wss://`).

## Key Features

- **Single-file deployment & local execution**: Wire protocol codec, `HMAC-SHA256` / `HKDF` authentication, and streaming SHA-256 are implemented in pure TypeScript without depending on `window.crypto.subtle`, so it can be opened directly via `file://` or served over plaintext `http://` on an intranet.
- **Multi-node management & config import/export**: Supports node grouping, search/filtering, RTT latency badges (`<80ms` / `<250ms` / `>=250ms`), light/dark theme switching, and `opslet-nodes.json` export/import (**merge** and **replace** modes, up to `500` nodes, sanitized by default to omit tokens and MQTT passwords).
- **Three functional panels**:
  - **Command Terminal**: Editable `CWD` with automatic `cd` tracking, environment variables, single-line (`Enter`, `100`-entry history) and multi-line script execution (`Ctrl+Enter` / `Cmd+Enter`), interactive `stdin`, process-tree termination, and parallel multi-node batch execution. The UI renders the latest `512 KiB` of output while keeping full logs in memory (`16 MiB` per entry, `64 MiB` global cap) for `.log` download.
  - **File Transfer**: Drag-and-drop or file-picker upload (relative paths automatically join with `cwd`, optional `mode` and overwrite toggle) and streaming download by remote path. HTTP, WS, and MQTT channels all support per-chunk SHA-256 verification and resumable transfer after disconnects (HTTP upload uses `/v1/file/upload` chunked commits; HTTP download automatically switches to `Range` chunked fetches on `413`). Browsers supporting the File System Access API stream large downloads directly to disk; unsupported browsers fall back to in-memory buffering (`256 MiB` per-file cap).
  - **Node Overview**: Displays node metadata, active transport channel, RTT, capability tags (`caps`), and runtime limits (`limits`), with latency probing and node info refresh.

## Requirements

- Node.js `>= 20` (running `npm test` requires native TypeScript support in Node.js `>= 22.18` / `>= 23.6`; `22.6–22.17` requires `--experimental-strip-types`)
- `npm`

## Development, Testing, and Build

```bash
npm install
npm run dev         # Start Vite dev server
npm run typecheck   # Run vue-tsc --noEmit type checking
npm test            # Run built-in TypeScript unit tests
npm run build       # Build single-file bundle -> dist/opslet-console.html
```

## Quick Start

1. Open the hosted console at `https://opslet.github.io/web-console/` (for `https://`/`wss://` or `localhost` agents), or download `opslet-console.html` from GitHub Releases / run `npm run build` locally to generate `dist/opslet-console.html` and open it directly in your browser for intranet plaintext `http://`/`ws://` environments.
2. Add a node in the left sidebar and enter the agent address (e.g., `http://127.0.0.1:8380`; bare `host:port` auto-completes the scheme) and token. For MQTT agents, select `mqtt` as the transport preference and fill in the broker's `ws://`/`wss://` URL (e.g., `ws://127.0.0.1:9001/mqtt`), target `node_id`, and optional prefix/username/password.
3. Click connect to manage the node across the **Command Terminal**, **File Transfer**, and **Node Overview** panels.

### Example: Try Online with Public MQTT

To test the hosted console without deploying a server or configuring TLS certificates, pair it with the public EMQX test broker:

1. Install and start an `opslet` agent with the one-click installer (auto-generates a random token and prints it at the end):

   ```sh
   # Linux / OpenWrt (POSIX sh)
   PREFIX="opslet-demo-$(openssl rand -hex 4)"
   curl -fsSL https://github.com/opslet/opslet/releases/latest/download/install.sh \
     | sudo sh -s -- \
       --id demo-node \
       --mqtt mqtts://broker.emqx.io:8883 \
       --mqtt-prefix "$PREFIX" \
     && echo "MQTT Prefix: $PREFIX"
   ```

   ```powershell
   # Windows (elevated PowerShell)
   $env:OPSLET_NODE_ID = 'demo-node'
   $env:OPSLET_MQTT = 'mqtts://broker.emqx.io:8883'
   $env:OPSLET_MQTT_PREFIX = "opslet-demo-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
   irm https://github.com/opslet/opslet/releases/latest/download/install.ps1 | iex
   Write-Host "MQTT Prefix: $env:OPSLET_MQTT_PREFIX"
   ```

2. Open `https://opslet.github.io/web-console/`, add a node in the left sidebar, and fill in:
   - **Transport**: `MQTT Broker (WebSocket MQTT 3.1.1)`
   - **MQTT Broker WebSocket URL**: `wss://broker.emqx.io:8084/mqtt`
   - **Target `node_id`**: `demo-node`
   - **Topic Prefix**: the `MQTT Prefix` printed in step 1
   - **Token**: the random token printed in step 1

   Alternatively, import the minimal `opslet-nodes.json` below in the sidebar (replace `mqttPrefix` with the value printed in step 1):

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

3. Click connect to use the **Command Terminal**, **File Transfer**, and **Node Overview** panels.

> **Public broker warning**: `broker.emqx.io` is a shared public test broker with no ACL isolation. **Do not use it for production workloads or sensitive data**, and always use a unique `--mqtt-prefix` and a strong token.

## Connection & Reconnect Behavior

- **Adaptive protocol (`auto`)**: Attempts WebSocket first (connect timeout `min(timeoutMs, 8s)`, in-band 2-step auth handshake timeout `min(timeoutMs, 5s)`) and falls back to HTTP `POST /v1/rpc` on non-auth errors. You can also pin `ws`, `http`, or `mqtt` explicitly.
- **Heartbeat & reconnect**: Connected nodes send `sys.ping` every `25s` (timeout `8s`). On unintended disconnects or `2` consecutive heartbeat failures, the WS channel automatically reconnects up to `8` times with exponential backoff (`1s..30s`); auth failures (`4401` / `UNAUTHORIZED`) stop reconnecting immediately and mark the node `error`. HTTP channels mark `error` after `2` consecutive heartbeat failures (no auto-reconnect).
- **MQTT connection & self-healing**: Built-in MQTT 3.1.1 over WebSocket stack generates a unique `ctrl_id` and performs the 2-step auth handshake; upon receiving a signature-verified `AUTH_RESET` at runtime, pending streams are aborted and re-handshaken automatically. Editing a connected node's address, token, or transport preference automatically disconnects the existing session.

## Operational Notes

- **Direct connection & MQTT broker (WebSocket) only**: Connects directly to an agent's forward HTTP/WS listener or via an MQTT broker's WebSocket port (e.g., Mosquitto `listener 9001` with `protocol websockets`, default path `/mqtt`) to reach `mqtt`-mode agents; reverse `ConsoleHub` is not supported. Each connection uses an independent `ctrl_id`, allowing concurrent management alongside other controllers.
- **Credential storage sanitization**: `mqttPassword` and `token` stay in session memory by default and are not written to `localStorage`. Tokens are persisted only when "Remember Token" is checked; exported JSON excludes secrets by default, and imported nodes reset the remember toggle to off.
- **CORS & cross-origin restrictions**: For cross-origin HTTP requests, the agent must be built with `OPSLET_ENABLE_CORS=ON` and allow the browser origin via `--cors-origin` (for the GitHub Pages deployment, allow `https://opslet.github.io` without the `/web-console` path). Direct connections to an MQTT broker's WebSocket port must also allow cross-origin access.
- **TLS certificates & mixed content**: HTTPS/WSS certificate validation is handled by the browser; the frontend cannot configure custom CAs or skip verification (self-signed certificates must be trusted in the browser or added to the OS trust store). HTTPS pages cannot connect to plaintext `http://` or `ws://` endpoints—use `https://` / `wss://` consistently in production.
- **Hosted GitHub Pages notes**: `https://opslet.github.io/web-console/` is served over HTTPS and cannot connect to non-localhost plaintext `http://`/`ws://` agents (use the offline `opslet-console.html` file instead). Because all GitHub Pages projects under `https://opslet.github.io` share the same origin and `localStorage`, keep "Remember Token" off for sensitive credentials on the hosted page.
- **Large downloads & directory browsing**: Browsers supporting the File System Access API (e.g., Chrome / Edge over HTTPS or `localhost`) stream large files directly to disk without hitting the `256 MiB` memory limit; other browsers fall back to in-memory `Blob` assembly (`256 MiB` per-file cap). For very large transfers, use `opsctl` or an SDK. Remote directory listing is not supported; enter the remote path manually to download.

## Directory Layout

```text
.
├── src/
│   ├── App.vue
│   ├── client/      # NodeConnection, SignedHttpClient, MqttChannel, resumable streaming transfer & FileSink
│   ├── components/  # Sidebar, node & import/export modals, command terminal & batch panel, file transfer & node overview
│   ├── proto/       # Pure TS wire protocol, security layer, MQTT-over-WS stack & streaming SHA-256
│   ├── stores/      # Multi-node state, connections, config import/export, command exec & file transfer modules
│   ├── styles/
│   └── utils/       # Byte/time formatting & browser file download helpers
├── tests/           # Built-in TypeScript unit tests
├── index.html
├── vite.config.ts
├── package.json
├── LICENSE
├── NOTICE
└── SECURITY.md
```

## License & Security

- Copyright (C) 2026 ZhangTianJie `<ztj1993@gmail.com>`; see [NOTICE](NOTICE).
- This project is licensed under `Apache-2.0`; see [LICENSE](LICENSE).
- Do not disclose security vulnerabilities via public issues; follow [SECURITY.md](SECURITY.md) for private reporting.
