# LocalProxy

轻量级本地 HTTP 代理转发管理控制台（面向 Linux 部署）。

将各类上游代理节点（`HTTP`、`HTTPS`、`SOCKS5`、`SOCKS5H`、`VLESS over WebSocket + TLS`）映射为本机独立的 HTTP 转发端口，方便浏览器、自动化任务、爬虫脚本和命令行工具直接以标准 HTTP 代理方式接入，各端口相互隔离、互不干扰。

## 功能特性

- **多协议上游转本地 HTTP 代理**
  - 支持 `http://`、`https://`、`socks://`、`socks5://`、`socks5h://` 上游代理
  - 内置纯 Node.js 实现的 **VLESS over WebSocket + TLS** 拨号器，支持 Cloudflare 边缘优选、失败冷却切换、WebSocket 保活及明文 HTTP 连接复用，无需额外安装第三方代理内核二进制
- **独立端口池与状态持久化**
  - Web 控制台默认监听 `12000` 端口
  - 转发端口池默认预留 `12001–12100`，添加节点时自动分配空闲端口
  - 节点配置保存在本地 SQLite 数据库（`data/proxy-manager.db`），上游代理地址与认证凭据使用 **AES-256-GCM** 加密落盘，服务重启后自动恢复运行中的转发端口
- **SSRF 安全防护与上游白名单**
  - 默认拦截内网、回环及链路本地地址（如 `127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`）与代理自回环
  - 支持在 Web 控制台「上游白名单」中按需放行指定域名、IP 或 IPv4 CIDR，即时生效
- **现代化 Web 管理界面**
  - 支持浅色 / 深色主题切换，零外部 CDN 依赖
  - 支持单个添加与多行批量导入，可选添加后立即启动转发
  - 支持按名称 / 端口 / 出口 IP 搜索、协议与运行状态筛选
  - 支持单节点与批量出口 IP / 延迟测速、一键复制本地代理地址与 `curl` 测试命令、一键全部启停及导出所有运行中代理地址

---

## 环境要求

- **操作系统**：Linux（Ubuntu / Debian / CentOS / Rocky Linux 等常见发行版）
- **Node.js**：`>= 18.0.0`（推荐使用 Node.js 20 或 22 LTS）
- **npm** 与 **git**

> 若系统环境中 `better-sqlite3` 无法命中预编译二进制文件，请先安装基础编译工具：
>
> - Ubuntu / Debian：`sudo apt update && sudo apt install -y build-essential python3`
> - CentOS / Rocky：`sudo dnf groupinstall -y "Development Tools" && sudo dnf install -y python3`

---

## 安装与启动（Linux 源码 + npm）

### 1. 克隆项目

```bash
git clone https://github.com/bitscr/LocalProxy.git
cd LocalProxy
```

### 2. 安装依赖

```bash
npm install
```

### 3. 启动服务

```bash
npm start
```

启动后默认输出：

```text
  Web UI   : http://127.0.0.1:12000
  转发监听 : 127.0.0.1:12001-12100
```

在浏览器打开 `http://127.0.0.1:12000` 即可进入管理控制台。

### 局域网或远程服务器访问

默认仅监听本机 `127.0.0.1`。如部署在远程 Linux 服务器并希望从外部访问 Web 控制台（建议配合反向代理、防火墙或内网 VPN 控制访问权限），可通过环境变量指定监听地址：

```bash
HOST=0.0.0.0 PORT=12000 npm start
```

若需要让其他机器也使用本机转发出来的 HTTP 代理端口，可同时指定 `PROXY_HOST=0.0.0.0`：

```bash
HOST=0.0.0.0 PROXY_HOST=0.0.0.0 npm start
```

---

## Linux 后台常驻运行（systemd）

推荐使用 `systemd` 托管服务，实现开机自启与异常自动重启。

创建服务文件 `/etc/systemd/system/localproxy.service`（请将 `/opt/LocalProxy` 和运行用户替换为你的实际路径与用户名）：

```ini
[Unit]
Description=LocalProxy Local HTTP Forward Proxy Console
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/LocalProxy
Environment=HOST=127.0.0.1
Environment=PORT=12000
Environment=PROXY_HOST=127.0.0.1
Environment=PORT_START=12001
Environment=PORT_END=12100
ExecStart=/usr/bin/env node server/index.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

加载并启动服务：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now localproxy
sudo systemctl status localproxy
```

查看运行日志：

```bash
journalctl -u localproxy -f
```

---

## 使用示例

在控制台添加并启动一个节点后（假设分配到本地端口 `12001`），任意支持 HTTP 代理的工具均可直接使用：

```bash
# curl 测试出口 IP
curl -x http://127.0.0.1:12001 https://api.ipify.org?format=json

# 作为命令行环境变量使用
export HTTP_PROXY=http://127.0.0.1:12001
export HTTPS_PROXY=http://127.0.0.1:12001
```

---

## 环境变量配置

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Web 控制台监听地址 |
| `PORT` | `12000` | Web 控制台监听端口 |
| `PROXY_HOST` | `127.0.0.1` | 本地 HTTP 转发端口监听地址 |
| `PORT_START` | `12001` | 可分配 HTTP 转发端口池起始端口 |
| `PORT_END` | `12100` | 可分配 HTTP 转发端口池结束端口 |
| `DATA_DIR` | `./data` | SQLite 数据文件存储目录 |
| `PROXY_ENCRYPTION_KEY` | 自动生成 | 可选自定义加密密钥（至少 16 个字符），留空则首次启动自动生成并存入数据库 |

## 支持的上游链接格式

- `http://[user:pass@]host:port`
- `https://[user:pass@]host:port`
- `socks5://[user:pass@]host:port`（兼容 `socks://`）
- `socks5h://[user:pass@]host:port`
- `vless://<uuid>@<host>:<port>?encryption=none&security=tls&type=ws&path=%2Fws&sni=<sni>[#节点名称]`

> 提示：VLESS 当前支持 `WebSocket + TLS` 传输形态，暂不支持 Reality、gRPC、XHTTP、XTLS Vision（flow）与 UDP。

## License

MIT
