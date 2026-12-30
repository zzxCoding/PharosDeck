<div align="center">
  <img src="docs/assets/pharosdeck-logo.svg" width="96" height="96" alt="PharosDeck Logo" />

  <h1>PharosDeck</h1>

  <p>
    <strong>A self-hosted service hub for engineering and operations teams</strong><br />
    Manage internal services, shared credentials, and uptime in one offline Docker container with a bilingual UI and a built-in MCP server.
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
    <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="deploy/README.md">Offline Install Guide</a> · <a href="docs/security.md">Security Design</a>
  </p>
</div>

## 18-second tour

Search for `订单 测试` (Orders · Test) to find the test log entry, switch to production, and browse the vault. Back in the directory, open **Account & Preferences** in the top right to switch to dark mode and English.

![PharosDeck v0.1.7 service search, environment switch, vault and display preferences](docs/assets/tour.gif)

*Recorded with isolated demo data. No passwords or secret values are shown.*

<details>
<summary><strong>Browse 11 screenshots · click to enlarge</strong></summary>

<table>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/directory.png"><img src="docs/assets/directory.png" alt="Service directory" width="100%" /></a><br /><strong>Service directory</strong></td>
    <td width="50%" align="center"><a href="docs/assets/dark.png"><img src="docs/assets/dark.png" alt="Dark mode" width="100%" /></a><br /><strong>Dark mode</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/search.png"><img src="docs/assets/search.png" alt="Command palette" width="100%" /></a><br /><strong>Command palette</strong></td>
    <td width="50%" align="center"><a href="docs/assets/detail.png"><img src="docs/assets/detail.png" alt="Test environment" width="100%" /></a><br /><strong>Test environment</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/vault.png"><img src="docs/assets/vault.png" alt="Credential vault" width="100%" /></a><br /><strong>Credential vault</strong></td>
    <td width="50%" align="center"><a href="docs/assets/team.png"><img src="docs/assets/team.png" alt="Team permissions" width="100%" /></a><br /><strong>Team permissions</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/mcp.png"><img src="docs/assets/mcp.png" alt="MCP tool permissions" width="100%" /></a><br /><strong>MCP tool permissions</strong></td>
    <td width="50%" align="center"><a href="docs/assets/list.png"><img src="docs/assets/list.png" alt="Group filter and paginated list" width="100%" /></a><br /><strong>Group filter and paginated list</strong></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="docs/assets/preferences.png"><img src="docs/assets/preferences.png" alt="Account & Preferences" width="100%" /></a><br /><strong>Account & Preferences</strong></td>
    <td width="50%" align="center"><a href="docs/assets/policy.png"><img src="docs/assets/policy.png" alt="Session timeouts" width="100%" /></a><br /><strong>Session timeouts</strong></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><a href="docs/assets/english.png"><img src="docs/assets/english.png" alt="English interface in dark mode" width="100%" /></a><br /><strong>English interface in dark mode</strong></td>
  </tr>
</table>

</details>

---

## What’s new

- **Switch languages offline.** Choose English or Simplified Chinese on the sign-in page or under **Account & Preferences**. You can also press `⌘K` / `Ctrl+K` and search for `> language`. Your browser remembers the selection.
- **Browse large lists by page.** Adjust the page size in the service directory, workspaces, vault, and team access views. The server pages incidents and audit events and returns a count matching the active filters.
- **Set session limits.** Go to **System Admin → Settings → Login Session & Timeout Policy** to adjust the three timers independently.

| Session setting | Fresh install default | Configuration field |
| --- | --- | --- |
| Idle timeout | 8 hours | `sessionIdleMinutes: 480` |
| Maximum lifetime | 7 days | `sessionMaxHours: 168` |
| Step-up verification window | 15 minutes | `stepUpWindowMinutes: 15` |

Setting the idle timeout to `0` still enforces the maximum lifetime. When you change the lifetime, the server recalculates expiration from each session’s original sign-in time. Shortening it may require some members to sign in again on their next request.

---

## Why PharosDeck?

Engineering teams running internal infrastructure typically juggle fragmented bookmarks, risky production links, untracked shared passwords, silent outages, and AI assistants that shouldn't touch secrets. **PharosDeck** ("Lighthouse Deck") brings these workflows into one self-contained, air-gapped control deck:

- **Offline operation**. Vue 3, Fastify, and Node.js 24 with built-in SQLite (WAL) run in one container. No external CDN, font service, telemetry, or separate database is required.
- **Multi-Environment Service Navigation & `⌘K` Command Palette**: Organize services by team, custom groups, and environments (`Prod`, `Test`, `Dev`, `General`) with personal drag-and-drop ordering, offline favicon caching, Markdown runbooks, member-level service whitelists, and offline Pinyin/keyword command search.
- **Scenario Workspaces & Parameterized Cross-System Lookups**: Bundle frequently used entries (e.g., *Daily Dev*, *Prod Release*, *Incident Triage*) with interactive checklists, runbooks, strict bound-environment drift protection, and parameterized URL templates (enter one order ID or trace ID to query multiple registered systems simultaneously).
- **Built-in Encrypted Shared Credential Vault**: Manage team accounts, API keys, tokens, and SSH keys using **Argon2id** + **AES-256-GCM** envelope encryption with an external read-only master key. Enforces per-member per-credential grants, expiration, anti-self-grant, optional offline TOTP step-up, fail-closed single-field audited reveal, optimistic locking, rotation checklists, and offboarding handover.
- **Health Trends, Incident Center & Maintenance Windows**: Built-in SSRF-hardened prober (`HEAD` with safe `GET` fallback and request deduplication), tiered rollup retention (`7d` raw / `90d` hourly / `365d` daily), debounced failure/recovery state machine, TLS certificate expiry alerts, maintenance windows, in-app notifications, and signed intranet webhooks.
- **Native Streamable HTTP MCP Server (`/mcp`)**: Scoped, revocable personal tokens for Cursor, Claude Desktop, Codex, and other MCP clients. Never exposes credential secrets; high-risk mutations (editing prod URLs, moving environments, deleting groups, proposing services) automatically route to human web approval with step-up verification and conflict detection.
- **Encrypted Backup & Portable Cross-Host Migration**: Online SQLite snapshots encrypted with `age` public keys, resumable master-key rotation, and passphrase-encrypted `.srbak` migration bundles that re-wrap credentials under the target host's master key in replace or merge mode.

---

## Architecture

```mermaid
flowchart TB
    K["Read-Only Secrets (/run/secrets)<br/>Master Key · TLS Cert/Key"] --> APP
    U["Team Member Browser"] -->|"HTTPS · Session + Step-Up"| APP
    U -->|"Direct Navigation (Target Auth)"| TARGET["Internal Web Services"]
    AI["AI Clients (Cursor / Claude / Codex)"] -->|"Streamable HTTP /mcp · Scoped Token"| APP

    subgraph APP["PharosDeck Container (Node.js 24 + Fastify + Vue 3)"]
        direction LR
        ID["Identity, Teams & RBAC"]
        CAT["Catalog, Workspaces & Lookups"]
        HLT["Prober, Trends & Incidents"]
        VLT["Encrypted Credential Vault"]
        MCP["MCP Server & Approvals"]
        AUD["Transactional Audit & Ops"]
    end

    APP -->|"SQLite WAL + Rollups"| DB[("Local Persistent Volume (/app/data)")]
    APP -->|"age Snapshots / .srbak"| BK["Encrypted Backups (/app/backup)"]
```

---

## Quick Start

### Option 1: Local Source with Demo Data

Requires **Node.js >= 24.0.0** (`.nvmrc` specifies `24.15.0`).

```bash
# 1. Install dependencies & build all workspaces
npm ci
npm run build

# 2. Seed clean demo data (non-production trial only)
npm run cli -- seed-demo

# 3. Start server (defaults to 127.0.0.1:18443; override via SR_PORT)
SR_PORT=18443 node apps/server/dist/src/main.js
```

Open `http://127.0.0.1:18443` and sign in with the demo credentials printed by `seed-demo`.

### Option 2: Single-Container Docker

```bash
docker build -t pharosdeck:0.1.7 .

mkdir -p ./data ./backup ./config ./secrets
cp deploy/config.example.yaml ./config/config.yaml

# Initialize master key, admin activation code, and age backup keypair
docker run --rm \
  -v "$PWD/data:/app/data" \
  -v "$PWD/backup:/app/backup" \
  -v "$PWD/config:/app/config:ro" \
  -v "$PWD/secrets:/run/secrets" \
  -e SR_TLS_ENABLED=false \
  pharosdeck:0.1.7 node tools/dist/cli.js init --generate-backup-key

# Start container (enable SR_TLS_ENABLED=true with internal CA certs for production)
docker run -d --name pharosdeck \
  -p 127.0.0.1:18443:8443 \
  -v "$PWD/data:/app/data" \
  -v "$PWD/backup:/app/backup" \
  -v "$PWD/config:/app/config:ro" \
  -v "$PWD/secrets:/run/secrets:ro" \
  -e SR_TLS_ENABLED=false \
  pharosdeck:0.1.7
```

### Option 3: Air-Gapped Linux AMD64 Bundles

Build offline install or upgrade bundles on a staging machine:

```bash
./deploy/bin/package-offline.sh            # Full offline install tarball
./deploy/bin/package-offline.sh --upgrade  # Upgrade bundle for 0.1.0–0.1.6 with rollback
```

---

## MCP Client Configuration

Generate a scoped personal token under **MCP → Create Access Token**, then connect any Streamable HTTP MCP client:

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

| Tool | Access Level | Summary |
| --- | --- | --- |
| `search_services` / `get_service` | Read-only | Search team-visible services, Markdown runbooks, owners, and entries |
| `check_service_status` | Read-only | Return cached status or live-probe up to 20 entries with permission re-checks |
| `list_service_groups` | Read-only | List custom service groups, order, and pending proposal counts |
| `list_expiring_credentials` | Read-only metadata | List visible expiring credential names/types/days left — **never returns secrets** |
| `get_proposal_status` | Read-only | Check approval status of proposals submitted by the caller |
| `update_service` / `manage_service_group` | Tiered risk | Low-risk edits apply directly; **production URL changes, env moves, and group deletions** create human approval proposals with conflict detection |
| `propose_service` | Approval required | Submit a new service proposal for human review |

---

## Verification & Compatibility

- **Automated Test Suite**: 54 automated tests (`38` server + `16` web) covering RBAC isolation, fail-closed audit injection, incident state machines, workspace environment drift protection, cross-host `.srbak` migration, master-key rotation, configurable session timeouts, server-side pagination, offline i18n, and MCP approvals.
- **Load Benchmark**: Tested with 50 members, 1,000 services, 3,000 entries, and 20 concurrent users — search P95 `< 170ms`, audited single-field reveal P95 `< 160ms`, `0` unaudited reveals.
- **Backward Compatibility Note**: Originally codenamed `service-router`. To keep existing `0.1.x` deployments and upgrade bundles seamlessly compatible, internal npm workspace names (`@service-router/*`), `SR_*` environment variables, `service-router.db`, and `.srbak` archive headers remain preserved.

---

## Acknowledgments & License

- UI visual language and interaction patterns inspired by [Tencent/LoopForge](https://github.com/Tencent/LoopForge).
- Health trends and maintenance window workflows inspired by [Uptime Kuma](https://github.com/louislam/uptime-kuma) and [Gatus](https://github.com/TwiN/gatus).
- Released under the [MIT License](LICENSE).
