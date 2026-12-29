# PharosDeck（灯塔）0.1.7 离线升级

> 兼容说明：为确保 `0.1.0` 至 `0.1.6` 存量部署无痛升级与回退，升级包文件名、镜像标签与 `SR_*` 环境变量沿用历史标识 `service-router`。

适用于 0.1.0 至 0.1.6 的 Linux AMD64 单服务 Docker Compose 离线部署。0.1.7 新增成员服务可见范围、命令搜索、工作空间、快捷联查、健康中心与通知。升级自动补齐历史表，已有成员默认保留全部服务可见范围。请在团队授权中按需收窄。

迁移导出支持仅业务数据模式，保留监控配置和维护计划，排除探测明细、聚合、健康状态、故障和通知。迁移文件限制 24 MiB，解压后限制 128 MiB。升级脚本仍使用完整数据库快照回退。

从 0.1.3 或更早版本升级时，公网与本机回环入口的检测默认开启，仍使用允许主机策略。只需检测私有内网地址的环境，可在升级前通过现有配置文件设置 `allowProbeExternalHosts: false`，或升级后在「系统管理 → 系统设置」的入口地址策略关闭。

从 0.1.2 及更早版本直升时，应用会迁移 SQLite 中的服务和凭据关联表，并按 0.1.3 的规则为历史登记人补齐缺少的权限。已有授予或撤销记录的权限会跳过。

## 升级前

准备维护窗口，在维护期间暂停访问和其他维护命令。使用原部署目录，核对其中的 `deploy.sh`、`compose.yaml`、`.env`、`images/`、`data/`、`backup/`、`config/`、`secrets/`。应用容器须将该目录下的 `data/` 挂载到 `/app/data`。主密钥和备份私钥请保留独立离线副本，给旧镜像归档、数据库快照、加密备份和 Docker 镜像留出空间。

把压缩包和同名 SHA-256 文件放在原部署目录以外。从可信渠道核对摘要，本包未附发行签名。把下方 `APP` 替换成实际部署目录。若已有实例使用自定义 Compose 项目名称，请在每次 `sudo` 后加上 `SR_PROJECT=实际项目名`。

```bash
sha256sum -c service-router-0.1.7-upgrade-linux-amd64.tar.gz.sha256 &&
  tar -xzf service-router-0.1.7-upgrade-linux-amd64.tar.gz
cd service-router-0.1.7-upgrade-linux-amd64
APP=/opt/service-router-0.1.0-linux-amd64
sudo ./upgrade.sh check "$APP" && sudo ./upgrade.sh apply "$APP"
```

`check` 校验包、当前安装及项目归属，不停服。`apply` 导入镜像，停止写入，生成加密备份与 SQLite 快照，再启动新镜像。升级沿用原配置、端口、证书、主密钥和数据目录。切换失败时脚本会尝试还原原镜像和数据库。

## 升级后

```bash
sudo "$APP/deploy.sh" check
sudo "$APP/deploy.sh" status
```

确认 `appVersion` 为 `0.1.7` 且容器健康。使用专用测试账号核验登录、服务目录、自定义分组、入口、操作说明、凭据授权和 MCP 审批流程。原部署目录中的 `.sr-rollback-before-0.1.7/` 保存本次升级前的程序和 SQLite 快照，内含业务数据和账号记录，请按原数据库级别保护。早期版本的回退目录仍可用于对应历史版本。

## 回退

回退会恢复本次升级前的程序和 SQLite 快照。**升级后新增或修改的服务、账号、凭据、授权与审计会从运行库回到升级前的状态**。回退前会为当前库生成一份加密备份。请在维护窗口执行，恢复服务访问前按最新清单复核账号、权限和凭据。若主密钥已更换，请走受控恢复流程。

```bash
sudo ./upgrade.sh rollback "$APP"
sudo "$APP/deploy.sh" check
sudo "$APP/deploy.sh" status
```

如自动恢复失败，保留 `.sr-upgrade.lock/`、快照和备份，核对容器状态和 `before/` 中的原程序及数据库文件。请勿重复执行初始化。
