<div align="center">
  <img src="docs/assets/pharosdeck-logo.svg" width="96" height="96" alt="PharosDeck Logo" />

  <h1>PharosDeck · 灯塔</h1>

  <p>
    <strong>面向研发与运维团队的离线自托管内网服务中心</strong><br />
    用一个 Docker 容器管理多环境入口、共享凭据和服务健康，支持中英文界面与 MCP 接入。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-0.1.7-7b61ff?style=flat-square" alt="Version 0.1.7" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D24.0-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 24" />
    <img src="https://img.shields.io/badge/Vue-3%20%2B%20TypeScript-42b883?style=flat-square&logo=vue.js&logoColor=white" alt="Vue 3 + TypeScript" />
    <img src="https://img.shields.io/badge/SQLite-WAL%20Single%20Container-003b57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite Single Container" />
    <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-0ea5e9?style=flat-square" alt="MCP Streamable HTTP" />
    <img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" />
  </p>

  <p>
    <strong>简体中文</strong> · <a href="README.en.md">English</a> · <a href="deploy/README.md">离线安装手册</a> · <a href="docs/security.md">安全模型</a>
  </p>
</div>

## 18 秒操作演示

输入 `订单 测试` 定位订单中心的测试日志入口，切换到生产环境，再查看凭据列表。回到首页后，从右上角的「账号与偏好设置」切换深色模式和英文界面。

![PharosDeck v0.1.7 演示：搜索入口、切换环境、浏览凭据列表和调整界面偏好](docs/assets/tour.gif)

*使用隔离演示数据录制，未展示密码或密钥值。*

<details>
<summary><strong>查看 11 张界面截图 · 点击图片放大</strong></summary>

<table>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/directory.png"><img src="docs/assets/directory.png" alt="服务导航" width="100%" /></a><br /><strong>服务导航</strong></td>
    <td width="50%" align="center"><a href="docs/assets/dark.png"><img src="docs/assets/dark.png" alt="深色模式" width="100%" /></a><br /><strong>深色模式</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/search.png"><img src="docs/assets/search.png" alt="命令搜索" width="100%" /></a><br /><strong>命令搜索</strong></td>
    <td width="50%" align="center"><a href="docs/assets/detail.png"><img src="docs/assets/detail.png" alt="测试环境详情" width="100%" /></a><br /><strong>测试环境详情</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/vault.png"><img src="docs/assets/vault.png" alt="凭据中心" width="100%" /></a><br /><strong>凭据中心</strong></td>
    <td width="50%" align="center"><a href="docs/assets/team.png"><img src="docs/assets/team.png" alt="团队授权" width="100%" /></a><br /><strong>团队授权</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/mcp.png"><img src="docs/assets/mcp.png" alt="MCP 工具权限" width="100%" /></a><br /><strong>MCP 工具权限</strong></td>
    <td width="50%" align="center"><a href="docs/assets/list.png"><img src="docs/assets/list.png" alt="分组筛选与清单分页" width="100%" /></a><br /><strong>分组筛选与清单分页</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/preferences.png"><img src="docs/assets/preferences.png" alt="账号与偏好设置" width="100%" /></a><br /><strong>账号与偏好设置</strong></td>
    <td width="50%" align="center"><a href="docs/assets/policy.png"><img src="docs/assets/policy.png" alt="登录会话与超时策略" width="100%" /></a><br /><strong>登录会话与超时策略</strong></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><a href="docs/assets/english.png"><img src="docs/assets/english.png" alt="英文界面 · 深色模式" width="100%" /></a><br /><strong>英文界面 · 深色模式</strong></td>
  </tr>
</table>

</details>

---

## 本次更新

- **离线切换中英文**。在登录页或「账号与偏好设置」选择简体中文或 English，也可以按 `⌘K` / `Ctrl+K` 搜索 `> 语言`。浏览器会记住你的选择。
- **大列表分页**。服务导航、工作空间、凭据中心和团队授权等页面可调整每页条数。故障列表和审计日志由服务端按页返回，记录总数随筛选条件变化。
- **管理员可调整登录时长**。进入「系统管理 → 系统设置 → 登录会话与超时策略」，分别设置以下三项。

| 会话选项 | 新安装默认值 | 配置文件字段 |
| --- | --- | --- |
| 空闲自动注销 | 8 小时 | `sessionIdleMinutes: 480` |
| 最长登录时长 | 7 天 | `sessionMaxHours: 168` |
| 二次验证有效期 | 15 分钟 | `stepUpWindowMinutes: 15` |

空闲超时设为 `0` 后，最长登录时长仍然生效。修改最长时长时，服务端会从每个会话的原始登录时间重新计算到期时间。缩短时长可能让部分成员在下次请求时需要重新登录。

---

## 为什么做 PharosDeck（灯塔）？

研发团队在日常内网协作中，往往同时面临五类割裂的痛点：

| 日常痛点 | PharosDeck 的解法 |
| --- | --- |
| **入口散落、测试/生产易点错** | 按团队与环境统一组织服务入口，醒目标识生产环境；按 `⌘K / Ctrl+K` 支持中文、全拼、首字母瞬间直达 |
| **排障或发版要重复开五六个系统** | 用**场景工作空间**一键拉起整套系统并附带检查清单；用**参数化快捷联查**输一个订单号同时打开详情、日志与对账 |
| **共享账号密码散在聊天记录，离职难交接** | 内置**零信任加密凭据库**：按人按条授权、有效期控制、禁止自授、单字段先审计后返回明文，并支持轮换核验与离组交接 |
| **内网系统挂了或证书过期没人知道** | 原生**健康趋势与故障中心**：连续失败防抖动状态机、24h/7d/30d 可用率、证书到期预警、计划维护窗口与内网 Webhook 通知 |
| **想让 AI 助手查内网系统，又怕泄露密钥** | 内置 **Streamable HTTP MCP 服务端**：作用域可控、绝不返回凭据明文；高风险变更自动转入网页端人工二次验证审批 |

> **离线优先，零外网依赖**：无需独立的 PostgreSQL、Redis、Vault 或 Nginx 容器，不请求外部 CDN、字体或遥测服务。一个 Docker 容器 + 本地 SQLite 数据目录即可在完全断网的内网机房独立运行。

---

## 核心功能

### 1. 多环境服务导航与智能命令面板 (`⌘K`)
- **精细化目录组织**：支持自定义服务分组（增删改、色标、排序）、多环境（生产 / 测试 / 开发 / 通用）隔离、个人拖拽排序、站点 Favicon 离线抓取缓存、Markdown 服务操作手册（Runbook）。
- **三种视图与一键分享**：支持卡片 / 清单 / 分栏视图；一键复制结构化服务信息、入口链接或 Markdown 摘要，自动携带团队与环境上下文，不串环境。
- **成员级服务访问白名单**：团队授权支持按成员配置「全部服务」或「指定服务白名单」，目录、搜索、工作空间、健康中心、凭据关联与 MCP 均统一受控。
- **本地离线 `⌘K` 命令面板**：无需大模型即可离线支持中文、全拼、首字母缩写（如 `ddzx` → 订单中心）、多词组合（如 `订单 测试`、`订单 日志`）、场景意图（`异常`、`即将过期`、`我的待办`）与 `>` 快捷动作，并提供上下键导航及上下文操作（复制地址、看文档、查凭据、立即探测）。

### 2. 场景工作空间与参数化跨系统联查
- **场景工作空间**：把「日常研发」「生产发布」「交易问题排查」等高频组合保存为个人或团队共享工作空间，支持自定义打开顺序、打开前健康状态预览、可持久化的交互式检查清单及 Markdown 操作步骤。
- **严格环境隔离**：区分「绑定环境」与「混合环境」模式；入口或联查模板后续若被移入其他环境，系统自动标记「环境已变更」并禁止一键直接打开；混合环境显著提示包含的生产入口与生产联查模板数量。
- **参数化快捷联查**：为服务登记安全 URL 模板（如 `https://logs.intra.example/search?traceId={traceId}`），仅限已登记主机、强制参数编码、禁止敏感凭据参数；在卡片或工作空间内输入一个单号即可跨系统联查多个平台。

### 3. 内置零信任加密凭据库
- **加密存储与密钥分离**：支持账号密码、API Key、Token、文本型 SSH 私钥；使用 **Argon2id** 哈希密码、**AES-256-GCM** 信封加密业务凭据与 TOTP 种子，主密钥独立挂载于只读密钥目录，与 SQLite 数据库分离。
- **最小权限与分权制衡**：平台管理员、目录维护者、授权负责人、审计员职责分离，均无默认明文取用权；凭据取用与更新按人按条授权，支持有效期与防自授校验，支持全局统一开关配置二次验证与离线 TOTP 动态口令。
- **单字段鉴权与先审计后返回**：目录、搜索、详情页绝不预取明文；查看或复制指定字段须先完成审计事务落盘（Fail-Closed，审计失败拒绝返回明文）。
- **轮换核验与离组交接**：每次更新凭据生成新版本号并校验并发冲突（409）；轮换任务锁定关联使用方清单逐项核验；冻结或移除账号时即时撤销会话、授权与 MCP 令牌，并自动生成团队待交接清单。

### 4. 服务健康趋势、故障中心与维护窗口
- **轻量内置探活**：支持手动与后台定时检测（1–1440 分钟可配），优先 `HEAD`、必要时安全降级 `GET`（不读响应体、不随重定向、不传查询串与凭据），内置 SSRF / 云元数据 / DNS 重绑定防护及并发探测去重。
- **智能异常状态机与分层聚合**：支持连续失败阈值防抖动（避免偶发抖动刷屏）、持续异常自动合并为同一故障、连续成功自动恢复并记录故障持续时间；探测记录采用 **7 天原始明细 + 90 天小时聚合 + 365 天每日聚合** 分层存储，首页健康卡片支持单入口增量缓存刷新。
- **故障协作与维护窗口**：支持故障认领、排查进展记录、手动结单；支持计划维护窗口（维护期间显示「维护中」、暂停告警通知且不惩罚可用率）；支持 HTTPS 证书到期提前提醒、站内通知中心与可选内网 Webhook 通知（企业微信 / 飞书 / 钉钉 / 通用 HMAC-SHA256 签名，密钥加密存储）。

### 5. 原生 MCP 服务端（AI 友好且安全可控）
- **Streamable HTTP `/mcp` 接口**：随主进程离线提供，按团队启用；成员签发个人短期或长期可撤销访问令牌，按工具逐项授权，调用权限严格取「成员当前实时权限 ∩ 令牌授权工具」交集。
- **按风险分级审批**：

| 工具名称 | 风险级别 | 说明 |
| --- | --- | --- |
| `search_services` / `get_service` | 只读直达 | 检索团队可见服务、Markdown 操作文档、负责人与入口 |
| `check_service_status` | 只读直达 | 读取状态缓存或实时探测（最多 20 条，返回前重检权限） |
| `list_service_groups` | 只读直达 | 列出自定义服务分组、排序与待审批建议数 |
| `list_expiring_credentials` | 只读脱敏 | 仅返回本人可见凭据的名称、类型、环境与剩余天数，**绝不返回密文或明文** |
| `get_proposal_status` | 只读直达 | 查询本人提交建议的审批进度 |
| `update_service` / `manage_service_group` | 分级执行 | 修改说明、Runbook、分组改名/新增与非生产入口直达；**修改生产入口、移动服务环境、删除分组**自动转入网页端二次验证人工审批（含并发变更冲突校验） |
| `propose_service` | 人工审批 | 提交新服务建议，经网页端核验后生效 |

### 6. 离线单容器运维与跨主机迁移
- **自定义品牌**。管理员可在系统设置中修改平台名称和副标题。
- **加密灾备与主密钥换代**：支持在线一致 SQLite 快照 + `age` 公钥端到端加密自动备份、断网异机恢复校验（自动进入恢复隔离模式），以及可断点续传的主密钥在线换代。
- **免主密钥跨机迁移包 (`.srbak`)**：口令端到端加密（`scrypt + AES-256-GCM`），支持全量替换或增量合并导入，自动以目标机主密钥重加密业务凭据、TOTP 与 Webhook 密钥；支持 4 档监控历史导出范围（仅业务数据 / 仅聚合统计 / 24h 明细 / 7d 明细），旧包导入自动幂等补齐聚合表。

---

## 系统架构

```mermaid
flowchart TB
    K["只读密钥目录 (/run/secrets)<br/>Master Key · TLS Cert/Key"] --> APP
    U["研发 / 运维浏览器"] -->|"HTTPS · 平台会话 + 二次验证"| APP
    U -->|"新标签直连（目标系统自认证）"| TARGET["内网业务系统 / 监控 / 日志"]
    AI["AI 客户端 (Cursor / Claude / Codex)"] -->|"Streamable HTTP /mcp · 个人作用域令牌"| APP

    subgraph APP["PharosDeck 单体容器 (Node.js 24 + Fastify + Vue 3)"]
        direction LR
        ID["身份、团队与白名单"]
        CAT["目录、工作空间与联查"]
        HLT["探活、趋势与故障中心"]
        VLT["零信任加密凭据库"]
        MCP["MCP 协议与审批流"]
        AUD["事务内审计与运维迁移"]
    end

    APP -->|"SQLite WAL + 分层聚合"| DB[("本地持久数据卷 (/app/data)")]
    APP -->|"age 公钥加密快照 / .srbak"| BK["加密备份目录 (/app/backup)"]
```

---

## 快速开始

### 方式一：本地源码启动（含演示数据，3 分钟体验）

环境要求：**Node.js >= 24.0.0**（推荐使用 `.nvmrc` 指定的 `24.15.0`）。

```bash
# 1. 安装依赖并全量构建
npm ci
npm run build

# 2. 初始化本地库并灌入演示数据（仅限非生产环境试用，包含示例团队、服务、凭据与工作空间）
npm run cli -- seed-demo

# 3. 启动服务（默认监听 127.0.0.1:18443，可通过 SR_PORT 自定义端口）
SR_PORT=18443 node apps/server/dist/src/main.js
```

浏览器打开 `http://127.0.0.1:18443`，使用 `seed-demo` 输出的演示账号即可体验完整功能（服务导航、`⌘K` 命令搜索、场景工作空间、快捷联查、凭据库、健康中心与 MCP 接入）。

### 方式二：Docker 构建运行

```bash
# 1. 构建单镜像（内置前端静态资源与服务端运行环境）
docker build -t pharosdeck:0.1.7 .

# 2. 准备本地目录并初始化主密钥与管理员激活码
mkdir -p ./data ./backup ./config ./secrets
cp deploy/config.example.yaml ./config/config.yaml

docker run --rm \
  -v "$PWD/data:/app/data" \
  -v "$PWD/backup:/app/backup" \
  -v "$PWD/config:/app/config:ro" \
  -v "$PWD/secrets:/run/secrets" \
  -e SR_TLS_ENABLED=false \
  pharosdeck:0.1.7 node tools/dist/cli.js init --generate-backup-key

# 3. 启动容器（生产环境建议开启 SR_TLS_ENABLED=true 并挂载 TLS 证书）
docker run -d --name pharosdeck \
  -p 127.0.0.1:18443:8443 \
  -v "$PWD/data:/app/data" \
  -v "$PWD/backup:/app/backup" \
  -v "$PWD/config:/app/config:ro" \
  -v "$PWD/secrets:/run/secrets:ro" \
  -e SR_TLS_ENABLED=false \
  pharosdeck:0.1.7
```

初始化命令会在终端一次性打印 `admin` 激活码与 `age` 备份私钥，请妥善保存后打开网页选择「账号激活」完成首次登录。

### 方式三：Linux AMD64 断网离线部署与升级

适合无公网内网机房交付。在打包机运行：

```bash
# 生成完整离线安装包（输出至 dist-offline/）
./deploy/bin/package-offline.sh

# 生成增量离线升级包（支持从 0.1.0–0.1.6 平滑升级与自动回退）
./deploy/bin/package-offline.sh --upgrade
```

目标机安装、自检、备份、升级与回退步骤详见 [离线安装手册](deploy/README.md) 与 [离线升级手册](deploy/UPGRADE.md)。

---

## MCP 客户端配置示例

在网页端进入 **MCP 接入 → 创建访问令牌**，按需勾选允许的工具并复制配置至 Cursor / Claude Desktop / Codex 等支持 Streamable HTTP 的客户端：

```json
{
  "mcpServers": {
    "pharosdeck": {
      "type": "streamable-http",
      "url": "https://your-pharosdeck-host:8443/mcp",
      "headers": {
        "Authorization": "Bearer <your-personal-mcp-token>"
      }
    }
  }
}
```

---

## 安全模型与实测基准

- **数据加密与防泄漏**：口令采用 Argon2id；业务凭据、TOTP 种子、Webhook 密钥均采用带 AAD 绑定的 AES-256-GCM 信封加密；前端采用 `Referrer-Policy: no-referrer`、安全新标签隔离（防 `window.opener` 劫持且避免 Chrome 拦截误判）及严格 URL 协议/敏感参数白名单校验。
- **Fail-Closed 事务审计**：敏感操作（凭据取用、授权变更、账号冻结、配置修改）与审计记录共处同一 SQLite 事务；日志提交失败则操作回滚并拒绝返回明文。
- **质量与性能实测**：
  - 自动化测试覆盖 **54 项用例**（服务端 38 项 + 前端 16 项），涵盖跨团队隔离、防越权反例、审计故障注入、故障状态机、工作空间环境漂移、跨机迁移重加密、主密钥换代、会话策略、服务端分页、离线多语言与 MCP 审批流。
  - 压测样本（50 名成员、1,000 个服务、3,000 个入口、20 并发）：内网检索 **P95 ≈ 119–169 ms**（目标 < 300 ms），单字段鉴权取用 **P95 ≈ 108–155 ms**（目标 < 500 ms），无审计泄漏次数为 **0**。

执行本地全量校验：

```bash
npm run typecheck
npm run build
npm test
```

---

## 项目结构

```text
.
├── apps/
│   ├── web/                # Vue 3 + TypeScript + Vite 前端（明暗双主题、零外链资源）
│   └── server/             # Node.js + Fastify + node:sqlite 后端与内置任务调度
├── packages/
│   └── contracts/          # 前后端共享 Zod Schema 与 DTO 契约
├── tools/                  # 离线运维 CLI（init / check / backup / restore / rotate-master-key / seed-demo）
├── deploy/                 # Linux AMD64 离线打包脚本、Compose 模板、安装与升级回退脚本
├── docs/                   # 安全设计、离线运维手册、ADR 决策记录与原始设计归档
└── GLOSSARY.md             # 领域术语表
```

> **历史命名兼容说明**：本项目原开发代号为 `service-router`。为保障已部署 `0.1.x` 实例的无痛升级与备份互通，内部 npm workspace 作用域（`@service-router/*`）、`SR_*` 环境变量前缀、默认数据库文件名（`service-router.db`）与 `.srbak` 迁移包内部格式标识保持向后兼容。

---

## 文档导航

- [身份、授权与凭据安全模型](docs/security.md)
- [离线交付、备份与异机恢复设计](docs/offline.md)
- [Linux AMD64 离线安装手册](deploy/README.md)
- [离线升级与回退操作手册](deploy/UPGRADE.md)
- [领域术语表](GLOSSARY.md)
- [架构决策记录（ADR）](docs/adr/0001-team-credentials.md) · [离线凭据库选型](docs/adr/0002-offline-vault.md)
- [原始立项设计文档（归档）](docs/DESIGN.md)

---

## 致谢与协议

- 管理界面视觉层次、动效与组件交互灵感借鉴自开源项目 [Tencent/LoopForge](https://github.com/Tencent/LoopForge)。
- 健康趋势与维护窗口交互参考了 [Uptime Kuma](https://github.com/louislam/uptime-kuma) 与 [Gatus](https://github.com/TwiN/gatus) 的产品实践。
- 本项目基于 [MIT License](LICENSE) 开源。
