# Mail Hub

[![GHCR](https://img.shields.io/badge/ghcr-ydddp%2Fmail--hub-blue)](https://github.com/ydddp/mail-hub/pkgs/container/mail-hub)
[![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](LICENSE)

多渠道临时邮箱聚合服务 — 统一 API 对接 10+ 邮件提供商，自动轮询收件、提取验证码。

[English](README_EN.md) | [API 文档](docs/API.md)

## 功能特性

- **10+ 渠道聚合** — 统一 REST API，无需对接各家 SDK
- **可见的调度顺序** — 不指定渠道时按你设定的顺序逐个尝试（可全局、可按目标服务），跳过禁用/限流/冷却中的，`/api/dispatch/preview` 可预演
- **自定义渠道** — Web UI 添加 REST / GraphQL 邮件渠道，无需写代码
- **验证码提取** — 自动识别数字、字母数字、链接型验证码；Outlook 支持匹配取码和按邮件 ID 继续获取
- **Outlook 收件与历史** — 接收时间精确到秒，分开展示收件别名与到达时段；有界扫描 Inbox/Junk，管理员可加载更早邮件
- **失败恢复与隔离** — 收件人及租期隔离；模板建号后认证失败保留恢复记录，避免重复创建和遗失凭据
- **账号池管理** — Outlook / YYDS Mail / IMAP 域名邮箱 / iCloud 别名批量管理
- **权限控制** — API Key 分级（管理员 / 普通用户 + 配额限制）
- **Gmail 别名生成器** — dot-trick / +后缀 / googlemail.com 等价域
- **中文 Web 面板** — 仪表盘、渠道管理、封禁表、系统设置
- **浏览器助手** — Tampermonkey 脚本，在注册网站上唤出面板取邮箱，自动填入地址和验证码；从你自己的 Mail Hub 安装和更新

## 快速开始

### Docker Compose（基础功能）

```bash
git clone https://github.com/ydddp/mail-hub.git
cd mail-hub
echo "API_SECRET=your-secret" > .env
docker compose up -d
```

浏览器打开 `http://localhost:3100`，用 `.env` 中设置的 `API_SECRET` 登录。

上面的命令只启动主 Mail Hub。**如果要启用子域名收信，完整部署必须再启动独立 SMTP 网关**；推荐在首次启动时就先在 `.env` 中加入独立密钥和 DNS-only 的公网 MX 主机名：

```dotenv
SMTP_GATEWAY_SECRET=用 openssl rand -hex 32 生成的值
SMTP_MX=mx.example.com
```

然后同时启动 Mail Hub 和独立 SMTP 容器：

```bash
docker compose --profile smtp up -d
```

这会使用同一个 Mail Hub 镜像启动两个容器：主服务监听 `3100`，SMTP 网关监听容器内的 `2525` 并映射到宿主机 `25`。**不需要 systemd**，但宿主机仍必须允许 TCP25，且需要自己把 `SMTP_MX` 的 A/AAAA 记录指向这台机器；管理台向导只负责域名级通配 MX、探针和验收，不会替你开云防火墙或创建这条基础 DNS 记录。

### Docker

```bash
docker run -d \
  --name mail-hub \
  -p 3100:3100 \
  -v ./data:/app/data \
  -e API_SECRET=your-secret \
  --restart unless-stopped \
  ghcr.io/ydddp/mail-hub:latest
```

### Node.js（开发）

需要 Node.js 22+（推荐 24 或 26 LTS）：

```bash
git clone https://github.com/ydddp/mail-hub.git
cd mail-hub
npm install
cp .env.example .env
# 编辑 .env，设置 API_SECRET
npm run dev
```

### PM2（生产）

```bash
npm install
npm run build
pm2 start ecosystem.config.cjs
```

## 配置

| 环境变量 | 必填 | 默认值 | 说明 |
|---------|------|--------|------|
| `API_SECRET` | 推荐 | — | 管理员密钥。留空则所有请求均为管理员（仅开发环境） |
| `PORT` | 否 | `3100` | 服务端口 |
| `HOST` | 否 | `0.0.0.0` | 监听地址 |
| `DB_PATH` | 否 | `./data/mail.db` | SQLite 数据库路径 |
| `PROXY_URL` | 否 | — | 出站代理，支持 http/https/socks5 |

详见 [.env.example](.env.example)。

## 浏览器助手

在注册网站上用的 Tampermonkey 脚本：唤出一条小面板取一个临时邮箱，点「填入」自动写进网页的邮箱框，收到邮件后再一键填入验证码或打开验证链接，最后上报成功或弃用并关闭邮箱。网页跳转（包括跳到第三方登录页）后会接着显示同一个邮箱。

先装好 [Tampermonkey](https://www.tampermonkey.net/)，再从下面两处任选一处安装：

- **从你的 Mail Hub 安装**：在后台「系统设置 → 浏览器助手」点「安装」，或打开 `https://<你的 Mail Hub>/userscript/mail-hub.user.js`。服务地址已预先填好，只需再填一个普通 API Key；以后从这台 Mail Hub 更新，版本始终和它一致。
- **从 GitHub 安装**：👉 [点此一键安装](https://raw.githubusercontent.com/ydddp/mail-hub/userscript/mail-hub.user.js)。适合用别人的 Mail Hub、手里只有一个 API Key 的情况。第一次连接要自己填服务地址；以后从 GitHub 更新，跟随最新正式版本。

脚本只是 Mail Hub 的客户端，两种装法都需要一台能连上的 Mail Hub 和一个 API Key。两处装的是同一个脚本，后装的会覆盖先装的，更新来源也随之改变。

详见 [userscript/README.md](userscript/README.md)。

## 内置渠道

### 模板渠道

以下渠道作为内置模板随服务发布，可在管理面板 **自定义渠道** 页面启用、停用、编辑：

| 渠道 | 默认 | 类型 | 保留时长 |
|------|------|------|----------|
| Mail.tm | ✅ | REST | 数天 |
| Mail.gw | ✅ | REST | 8 天 |
| TempMail.lol | ✅ | REST | 1 小时 |
| TempMailKey | ✅ | REST | 24 小时 |
| TempMail.ing | ✅ | REST | 10 分钟 |
| Temp-Mail.io | ✅ | REST | ~24 小时 |
| Maildrop.cc | ✅ | GraphQL | ~24 小时（公开可读） |
| Catchmail.io | ✅ | REST | 7 天 |
| NiMail.cn | ✅ | REST | 10 分钟 |
| Guerrilla Mail | ✅ | REST | 1 小时 |
| Dropmail.me | ❌ | GraphQL | 10 分钟。需在 [dropmail.me/api](https://dropmail.me/api/) 申请 token，编辑模板替换 `PASTE_YOUR_TOKEN_HERE` 后启用 |

> 删除内置模板只删数据库行，重启后自动还原。

### 硬编码渠道

以下渠道为代码内置（非模板），通过 **渠道管理** 页面配置启用、是否参与自动调度和调度顺序，并有独立管理界面（侧边栏入口）：

| 渠道 | 类型 | 说明 |
|------|------|------|
| Outlook | 账号池 | 导入 Outlook 账号，自动识别 Microsoft Graph、Outlook REST 与 IMAP XOAUTH2（含 Thunderbird 公共 OAuth 令牌）；支持裸账号授权补全；1:1 分配，关闭后回池；可选 `+` 子地址别名；账号页可分开展示收件地址和到达时段，并加载更早邮件 |
| YYDS Mail | API Key 池 | 导入 Key，按 key 轮转，单 Key 每日 20,000 次调用 |
| 域名邮箱 | 账号池 | Cloudflare Email Worker 本地收件或传统 IMAP，均用 `provider: "imap"`；默认调度顺序排最前 |
| iCloud 别名 | 地址池 | 用 iCloud+ 的隐藏邮件地址签发 `@icloud.com` 地址，转发到你自己的信箱后按收件人分拣；地址回收复用，后台按 Apple 的限速自动补货 |

## 用自己的域名收件

准备一个托管在 Cloudflare 的域名和可从公网访问的 HTTPS Mail Hub，设置独立的管理员 `API_SECRET`。打开 **域名邮箱 → 接入 Worker**，填域名（不是邮箱地址），核对自动填入的 Mail Hub 网址。

- **我自己配置**：照向导复制 Worker 脚本、接收地址和一次性显示的接收密钥，在 Cloudflare 部署并设置 Catch-all。不需要提供 Cloudflare Token。
- **用 Token 自动接入**：按向导申请限账户、限域名的 API Token。先预览，确认后再创建或复用 `mail-hub-inbound` 并设置 Catch-all。不会保存 Token，操作完成后可以撤销。已有其他收信服务的 MX 时先确认迁移方案，不要删除记录。

从其他邮箱给向导提供的测试地址发信，检查送达，再确认接入。多个域名可共用同一 Worker；**批量导入域名只改 Mail Hub，不部署 Worker，也不检查实际送达**。发号开关不影响收件。恢复 IMAP 前先把 Cloudflare 路由切回原邮箱。详见 [管理 API](docs/API.md#imap-domain-email-admin)。

如需子域名，在 **域名邮箱 → 子域名收信** 按域接入[独立 SMTP 网关](docs/API.md#smtp-subdomains)，建箱时即可指定标签、从词典选取、随机生成或按比例混用根域与词典子域，原有根域收信不变。

## 自定义渠道

管理面板 **自定义渠道** 页面可通过 JSON 配置添加任意 REST 或 GraphQL 邮件渠道：

1. 点击 **新建渠道**
2. 从下拉选择预设模板：
   - **两步创建 + Bearer** — Mail.tm 风格（先 POST 创建账号，再 POST 换 token）
   - **API Key Header** — 全局认证头（如 `X-Api-Key`）
   - **无认证** — 详情直接复用列表返回的 item
   - **GraphQL POST + body** — Dropmail 风格（同 URL POST + `{query: "..."}`）
3. 填表单或直接编辑右侧 JSON
4. **测试连接** 跑全链路验证：getDomains → createInbox → getMessages → deleteInbox
5. 保存即生效，无需重启

## 内置工具

**Gmail 别名生成器**（侧边栏 **Gmail 别名**）：基于 dot-trick、`+` 后缀、googlemail.com 等价域生成大量别名，全部进入同一收件箱。纯前端运行，无需配置。

## API 概览

所有 `/api/*` 接口需携带 Bearer Token：

```
Authorization: Bearer <your-api-secret-or-api-key>
```

```bash
# 创建收件箱
curl -X POST http://localhost:3100/api/inbox \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"for": "twitter.com"}'

# 创建收件箱（要一个别名地址，如 account+ab12cd@outlook.com）
# 标签由服务端生成；仅 Outlook 支持，其他渠道忽略此项
curl -X POST http://localhost:3100/api/inbox \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"for": "twitter.com", "alias": true}'

# 多个 Apple ID 时指定用哪个签发地址（仅 iCloud 渠道）
# 不传则从所有可用账号里挑用得最少的那个地址
curl -X POST http://localhost:3100/api/inbox \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"for": "twitter.com", "provider": "icloud", "account": "me@icloud.com"}'

# 获取邮件
curl http://localhost:3100/api/inbox/{id}/messages \
  -H "Authorization: Bearer YOUR_KEY"

# 提取验证码（支持长轮询）
curl "http://localhost:3100/api/inbox/{id}/code?wait=true" \
  -H "Authorization: Bearer YOUR_KEY"

# Outlook 多次取件：重复传入已返回的 messageId，同秒其他邮件仍可匹配
curl "http://localhost:3100/api/inbox/{id}/code?selection=matching&wait=true&excludeMessageId=message-123" \
  -H "Authorization: Bearer YOUR_KEY"

# 上报结果（outcome 支持 success / fail / discard；旧字段 success: true/false 仍向后兼容）
curl -X POST http://localhost:3100/api/inbox/{id}/report \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"outcome": "success", "service": "twitter.com"}'

# 弃用当前 Outlook 账号 / iCloud 别名（仅对该服务排除，不触发域名自动封禁）
curl -X POST http://localhost:3100/api/inbox/{id}/report \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"outcome": "discard", "service": "twitter.com"}'

# 关闭收件箱
curl -X DELETE http://localhost:3100/api/inbox/{id} \
  -H "Authorization: Bearer YOUR_KEY"
```

典型流程：`创建 → 提取验证码 → 上报结果 → 关闭`

完整 API 文档：[docs/API.md](docs/API.md)
AI/LLM 集成端点：`GET /v1/llms.txt`（无需认证）

## License

[AGPL-3.0-or-later](LICENSE)
