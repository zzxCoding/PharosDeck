// 仅供本地原型试用，打包时排除此模块及其中的演示账号。
import fs from 'node:fs';
import {
  AppDatabase,
  AuditService,
  CatalogService,
  encryptEnvelope,
  generateId,
  generateMasterKeyMaterial,
  generateTotpSecret,
  hashPassword,
  IdentityService,
  loadConfig,
  loadMasterKeyRingFromFiles,
  McpService,
  VaultService,
  writeMasterKeyFile,
} from '@service-router/server';

export async function cmdSeedDemo(flags: Map<string, string | boolean>): Promise<void> {
  const config = loadConfig();
  const force = Boolean(flags.get('force'));
  if (force) {
    for (const p of [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
  if (!fs.existsSync(config.masterKeyPath)) {
    const mat = generateMasterKeyMaterial();
    writeMasterKeyFile(config.masterKeyPath, mat.rawText);
  }
  const keyRing = loadMasterKeyRingFromFiles(config.masterKeyPath);
  const appDb = fs.existsSync(config.dbPath)
    ? AppDatabase.openAndVerify(config.dbPath, keyRing, false)
    : AppDatabase.initializeNew(config.dbPath, keyRing).appDb;

  try {
    const audit = new AuditService(appDb);
    const identity = new IdentityService(appDb, keyRing, config, audit);
    const catalog = new CatalogService(appDb, config, identity, audit);
    const vault = new VaultService(appDb, keyRing, config, identity, audit);
    const mcp = new McpService(appDb, config, identity, catalog, audit);

    const existingUsers = appDb.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
    if (existingUsers.cnt > 0) {
      process.stdout.write('数据库已有用户数据，跳过演示数据填充（如需重置请加 --force）。\n');
      return;
    }

    const demoPass = 'DemoPass#2026!';
    const demoHash = await hashPassword(demoPass, config.fastKdfForTests);
    const now = Date.now();
    const DAY = 86_400_000;

    const makeActiveUser = (
      username: string,
      displayName: string,
      jobTitle: string,
      avatarColor: string,
      isAdmin: boolean,
      withTotp: boolean,
    ) => {
      const created = identity.createPlatformUser(
        { username, displayName, jobTitle, isPlatformAdmin: isAdmin },
        { userId: null, displayName: 'seed-demo' },
        generateId('req'),
      );
      const totpSecret = withTotp ? generateTotpSecret() : null;
      const totpEnv = totpSecret
        ? JSON.stringify(
            encryptEnvelope(
              keyRing,
              {
                formatVersion: 1,
                purpose: 'totp_seed',
                scopeId: created.user.id,
                objectId: 'totp_seed',
                recordVersion: 1,
              },
              totpSecret,
            ),
          )
        : null;
      appDb.db
        .prepare(
          `UPDATE users
           SET password_hash = ?, status = 'active', avatar_color = ?,
               totp_enabled = ?, totp_seed_envelope = ?, totp_seed_version = ?
           WHERE id = ?`,
        )
        .run(demoHash, avatarColor, withTotp ? 1 : 0, totpEnv, withTotp ? 1 : 0, created.user.id);
      return { id: created.user.id, username, displayName, totpSecret };
    };

    // 7 members in 交易研发组 (matching prototype/model.ts) + 王伟 in 平台基础设施组
    const lin = makeActiveUser('linzhiyuan', '林知远', '平台研发', '#187d70', true, true);
    const chen = makeActiveUser('chenyutong', '陈雨桐', '质量保障', '#7652c7', false, false);
    const zhou = makeActiveUser('zhouhang', '周航', '后端研发', '#356db4', false, true);
    const xu = makeActiveUser('xuyinuo', '许一诺', '前端研发', '#b4673a', false, true);
    const jiang = makeActiveUser('jiangminghui', '江明辉', '安全合规', '#416475', false, true);
    const su = makeActiveUser('sushan', '苏珊', '平台运维', '#a05073', false, true);
    const lu = makeActiveUser('luyuan', '陆远', '后端研发', '#327864', false, true);
    const infraLead = makeActiveUser('wangwei', '王伟', '基础架构', '#326ce5', false, true);

    const trading = identity.createTeam(
      { name: '交易研发组', slug: 'trading-rd', initialManagerUserId: lin.id, mcpEnabled: true },
      { userId: lin.id, displayName: lin.displayName },
      generateId('req'),
    );
    const infra = identity.createTeam(
      { name: '平台基础设施组', slug: 'platform-infra', initialManagerUserId: infraLead.id, mcpEnabled: true },
      { userId: lin.id, displayName: lin.displayName },
      generateId('req'),
    );

    const ctxFor = (userId: string) => {
      const user = appDb.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as any;
      const teams = identity.getUserTeams(userId);
      return {
        user,
        session: {
          id: 'seed',
          user_id: userId,
          csrf_token: 'seed',
          created_at: now,
          last_seen_at: now,
          expires_at: now + 3600_000,
          verified_until: now + 3600_000,
          revoked_at: null,
        },
        teams,
        totpRequired: false,
      };
    };

    const linCtx = ctxFor(lin.id);
    const infraCtx = ctxFor(infraLead.id);

    // Add remaining 6 members to 交易研发组
    const chenMem = identity.addTeamMember(linCtx, trading.teamId, { userId: chen.id, roles: ['member'] }, generateId('req'));
    const zhouMem = identity.addTeamMember(linCtx, trading.teamId, { userId: zhou.id, roles: ['member', 'directory_maintainer'] }, generateId('req'));
    const xuMem = identity.addTeamMember(linCtx, trading.teamId, { userId: xu.id, roles: ['member'] }, generateId('req'));
    const jiangMem = identity.addTeamMember(linCtx, trading.teamId, { userId: jiang.id, roles: ['member', 'auditor'] }, generateId('req'));
    const suMem = identity.addTeamMember(linCtx, trading.teamId, { userId: su.id, roles: ['member', 'grant_manager', 'directory_maintainer'] }, generateId('req'));
    const luMem = identity.addTeamMember(linCtx, trading.teamId, { userId: lu.id, roles: ['member'] }, generateId('req'));
    // Add linzhiyuan as regular member of 平台基础设施组 to showcase multi-team switcher (while chen & wangwei stay single-team isolated)
    identity.addTeamMember(infraCtx, infra.teamId, { userId: lin.id, roles: ['member'] }, generateId('req'));

    const linTradingMemId = linCtx.teams.find((t) => t.id === trading.teamId)!.membershipId;

    const envMap = new Map(trading.environments.map((e) => [e.name, e.id]));
    const prodEnv = envMap.get('生产')!;
    const testEnv = envMap.get('测试')!;
    const devEnv = envMap.get('开发')!;
    const genEnv = envMap.get('通用')!;

    type DemoSvcSpec = {
      key: string;
      name: string;
      groupName: string;
      host: string;
      icon: string;
      color: string;
      description: string;
      ownerMembershipId: string;
      aliases: string[];
      tags: string[];
      envs: Array<'生产' | '测试' | '开发' | '通用'>;
      hasLogsAndApi: boolean;
    };

    const demoServices: DemoSvcSpec[] = [
      {
        key: 'orders',
        name: '订单中心',
        groupName: '业务系统',
        host: 'orders',
        icon: 'ShoppingBag',
        color: '#366be6',
        description: '订单管理、售后与履约查询，覆盖交易下单至履约闭环。',
        ownerMembershipId: zhouMem.membershipId,
        aliases: ['orders', 'oms'],
        tags: ['核心交易', '订单'],
        envs: ['生产', '测试', '开发'],
        hasLogsAndApi: true,
      },
      {
        key: 'git',
        name: 'GitLab',
        groupName: '研发工具',
        host: 'gitlab',
        icon: 'SiGitlab',
        color: '#ec6329',
        description: '代码仓库、合并请求评审与内网 CI Runner 托管平台。',
        ownerMembershipId: linTradingMemId,
        aliases: ['git', 'code'],
        tags: ['源码', '代码评审'],
        envs: ['通用'],
        hasLogsAndApi: false,
      },
      {
        key: 'graf',
        name: 'Grafana',
        groupName: '监控运维',
        host: 'grafana',
        icon: 'SiGrafana',
        color: '#f28516',
        description: '服务核心指标、SLO 延迟看板与告警可视化平台。',
        ownerMembershipId: suMem.membershipId,
        aliases: ['metrics', 'monitor'],
        tags: ['监控', '可观测'],
        envs: ['生产', '测试'],
        hasLogsAndApi: false,
      },
      {
        key: 'wiki',
        name: 'WeKnora',
        groupName: '知识文档',
        host: 'wiki',
        icon: 'BookOpen',
        color: '#0b9f83',
        description: '团队知识库、架构评审归档与离线文档智能问答入口。',
        ownerMembershipId: xuMem.membershipId,
        aliases: ['wiki', 'kb'],
        tags: ['知识库', '文档'],
        envs: ['生产', '测试'],
        hasLogsAndApi: true,
      },
      {
        key: 'fly',
        name: 'Flydb',
        groupName: '研发工具',
        host: 'flydb',
        icon: 'Database',
        color: '#635ad9',
        description: '数据库 Schema 版本管理、预检校验与变更迁移发布台。',
        ownerMembershipId: linTradingMemId,
        aliases: ['db', 'migration'],
        tags: ['数据库', '变更发布'],
        envs: ['生产', '测试', '开发'],
        hasLogsAndApi: true,
      },
      {
        key: 'pay',
        name: '支付网关',
        groupName: '业务系统',
        host: 'pay',
        icon: 'WalletCards',
        color: '#0988bb',
        description: '支付渠道路由配置、清结算状态核查与交易明细查询。',
        ownerMembershipId: zhouMem.membershipId,
        aliases: ['pay', 'payment'],
        tags: ['支付', '核心交易'],
        envs: ['生产', '测试'],
        hasLogsAndApi: true,
      },
      {
        key: 'sonar',
        name: 'SonarQube',
        groupName: '研发工具',
        host: 'sonar',
        icon: 'SiSonarqubeserver',
        color: '#2976aa',
        description: '代码静态质量扫描、覆盖率门禁与安全漏洞规则分析。',
        ownerMembershipId: jiangMem.membershipId,
        aliases: ['sonar', 'qa'],
        tags: ['代码质量', '安全扫描'],
        envs: ['通用'],
        hasLogsAndApi: false,
      },
      {
        key: 'sentry',
        name: 'Sentry',
        groupName: '监控运维',
        host: 'sentry',
        icon: 'SiSentry',
        color: '#544274',
        description: '前后端实时异常堆栈追踪、发布版本回归与告警分派。',
        ownerMembershipId: suMem.membershipId,
        aliases: ['errors', 'trace'],
        tags: ['错误追踪', '告警'],
        envs: ['通用'],
        hasLogsAndApi: false,
      },
      {
        key: 'ledger',
        name: '对账平台',
        groupName: '业务系统',
        host: 'ledger',
        icon: 'ReceiptText',
        color: '#258966',
        description: '日终交易流水核对、长短款差异挂账与调账审计平台。',
        ownerMembershipId: zhouMem.membershipId,
        aliases: ['ledger', 'reconcile'],
        tags: ['财务', '对账'],
        envs: ['生产', '测试'],
        hasLogsAndApi: true,
      },
      {
        key: 'jenkins',
        name: 'Jenkins',
        groupName: '研发工具',
        host: 'jenkins',
        icon: 'SiJenkins',
        color: '#c14947',
        description: '持续集成流水线、制品打包与离线镜像构建任务台。',
        ownerMembershipId: linTradingMemId,
        aliases: ['ci', 'build'],
        tags: ['持续集成', '构建'],
        envs: ['通用'],
        hasLogsAndApi: false,
      },
      {
        key: 'kube',
        name: 'Kubernetes',
        groupName: '监控运维',
        host: 'k8s',
        icon: 'SiKubernetes',
        color: '#326ce5',
        description: '容器集群调度、工作负载状态巡检与命名空间配额管理。',
        ownerMembershipId: suMem.membershipId,
        aliases: ['k8s', 'cluster'],
        tags: ['容器', '集群'],
        envs: ['生产', '测试'],
        hasLogsAndApi: false,
      },
      {
        key: 'manual',
        name: '研发手册',
        groupName: '知识文档',
        host: 'docs',
        icon: 'NotebookText',
        color: '#a96820',
        description: '研发流程规范、值班响应指南与标准发布检查清单。',
        ownerMembershipId: xuMem.membershipId,
        aliases: ['docs', 'handbook'],
        tags: ['规范', 'SOP'],
        envs: ['通用'],
        hasLogsAndApi: false,
      },
    ];

    const serviceIds = new Map<string, string>();
    const seIdMap = new Map<string, string>(); // `${key}:${envName}` -> serviceEnvId
    const entryIdMap = new Map<string, string>(); // `${key}:${envName}:${label}` -> entryId

    for (const spec of demoServices) {
      const firstEnv = spec.envs[0]!;
      const firstPrefix = firstEnv === '开发' ? 'dev.' : firstEnv === '测试' ? 'test.' : '';
      const firstBase = `https://${firstPrefix}${spec.host}.intra.example`;
      const primaryLabel = spec.groupName === '业务系统' ? '管理后台' : '主入口';

      const created = catalog.createService(
        linCtx,
        trading.teamId,
        {
          name: spec.name,
          description: spec.description,
          groupName: spec.groupName,
          aliases: spec.aliases,
          tags: spec.tags,
          icon: spec.icon,
          color: spec.color,
          ownerMembershipId: spec.ownerMembershipId,
          envId: envMap.get(firstEnv)!,
          entryLabel: primaryLabel,
          entryUrl: firstBase,
          entryIcon: 'Globe',
        },
        generateId('req'),
      );
      serviceIds.set(spec.key, created.id);

      for (let ei = 0; ei < spec.envs.length; ei++) {
        const envName = spec.envs[ei]!;
        const envId = envMap.get(envName)!;
        const prefix = envName === '开发' ? 'dev.' : envName === '测试' ? 'test.' : '';
        const base = `https://${prefix}${spec.host}.intra.example`;

        if (ei > 0) {
          catalog.createEntry(
            linCtx,
            trading.teamId,
            created.id,
            { envId, label: primaryLabel, url: base, icon: 'Globe' },
            generateId('req'),
          );
        }
        if (spec.hasLogsAndApi) {
          catalog.createEntry(
            linCtx,
            trading.teamId,
            created.id,
            { envId, label: '运行日志', url: `https://${prefix}logs.intra.example/${spec.host}`, icon: 'SquareTerminal' },
            generateId('req'),
          );
          catalog.createEntry(
            linCtx,
            trading.teamId,
            created.id,
            { envId, label: '接口文档', url: `${base}/api-docs`, icon: 'FileText' },
            generateId('req'),
          );
        }
        catalog.createEntry(
          linCtx,
          trading.teamId,
          created.id,
          { envId, label: '操作手册', url: `https://docs.intra.example/${spec.host}/manual`, icon: 'BookOpen' },
          generateId('req'),
        );
      }

      const detail = catalog.getServiceDetail(linCtx, trading.teamId, created.id);
      for (const env of detail.environments) {
        seIdMap.set(`${spec.key}:${env.envName}`, env.serviceEnvId);
        for (const en of env.entries) {
          entryIdMap.set(`${spec.key}:${env.envName}:${en.label}`, en.id);
        }
      }
    }

    // Seed isolated second team (平台基础设施组) services
    const infraProd = infra.environments.find((e) => e.name === '生产')!.id;
    const infraGen = infra.environments.find((e) => e.name === '通用')!.id;
    catalog.createService(
      infraCtx,
      infra.teamId,
      {
        name: '堡垒机控制台',
        description: '仅基础设施组可见的内部服务器跳板与审计录屏控制台。',
        groupName: '监控运维',
        aliases: ['bastion', 'jumpserver'],
        tags: ['运维隔离', '堡垒机'],
        icon: 'Server',
        color: '#326ce5',
        envId: infraProd,
        entryLabel: '主入口',
        entryUrl: 'https://bastion.intra.example',
        entryIcon: 'Globe',
      },
      generateId('req'),
    );
    catalog.createService(
      infraCtx,
      infra.teamId,
      {
        name: '内网 DNS 路由台',
        description: '机房内网域名解析、健康摘除与灰度流量切换管理台。',
        groupName: '研发工具',
        aliases: ['dns', 'route'],
        tags: ['内网解析', '基础设施'],
        icon: 'Network',
        color: '#0b9f83',
        envId: infraGen,
        entryLabel: '主入口',
        entryUrl: 'https://dns.intra.example',
        entryIcon: 'Globe',
      },
      generateId('req'),
    );

    // Seed all 9 simulated credentials matching prototype/model.ts
    const suCtx = ctxFor(su.id);
    const zhouCtx = ctxFor(zhou.id);
    const chenCtx = ctxFor(chen.id);

    const cred1 = vault.createCredential(
      linCtx,
      trading.teamId,
      {
        envId: prodEnv,
        name: '订单后台只读账号',
        kind: 'password',
        purpose: '排查线上订单异常与履约轨迹',
        ownerMembershipId: linTradingMemId,
        expiresAt: null,
        serviceEnvIds: [seIdMap.get('orders:生产')!],
        payload: { username: 'demo_ro_orders', password: 'DEMO-ONLY-RO-PASSWORD-V3' },
      },
      generateId('req'),
    );

    const cred2 = vault.createCredential(
      linCtx,
      trading.teamId,
      {
        envId: prodEnv,
        name: '对账接口密钥',
        kind: 'api_key',
        purpose: '夜间交易自动对账与长短款核验',
        ownerMembershipId: zhouMem.membershipId,
        expiresAt: now + 7 * DAY,
        serviceEnvIds: [seIdMap.get('orders:生产')!, seIdMap.get('ledger:生产')!],
        payload: { secret: 'DEMO-ONLY-RECONCILE-API-KEY-V5' },
      },
      generateId('req'),
    );

    const cred3 = vault.createCredential(
      linCtx,
      trading.teamId,
      {
        envId: genEnv,
        name: 'GitLab 部署令牌',
        kind: 'token',
        purpose: 'Jenkins 自动拉取代码仓库与发布标签',
        ownerMembershipId: linTradingMemId,
        expiresAt: now + 63 * DAY,
        serviceEnvIds: [seIdMap.get('git:通用')!, seIdMap.get('jenkins:通用')!],
        payload: { secret: 'DEMO-ONLY-GLPAT-DEPLOY-TOKEN-V2' },
      },
      generateId('req'),
    );

    const cred4 = vault.createCredential(
      suCtx,
      trading.teamId,
      {
        envId: prodEnv,
        name: '监控面板账号',
        kind: 'password',
        purpose: '线上核心 SLO 指标看板巡检账号',
        ownerMembershipId: suMem.membershipId,
        expiresAt: now + 3 * DAY,
        serviceEnvIds: [seIdMap.get('graf:生产')!],
        payload: { username: 'demo_grafana_ops', password: 'DEMO-ONLY-GRAFANA-PASS-V4' },
      },
      generateId('req'),
    );

    const cred5 = vault.createCredential(
      linCtx,
      trading.teamId,
      {
        envId: testEnv,
        name: '订单联调账号',
        kind: 'password',
        purpose: '测试环境集成联调与自动化回归',
        ownerMembershipId: chenMem.membershipId,
        expiresAt: now + 91 * DAY,
        serviceEnvIds: [seIdMap.get('orders:测试')!],
        payload: { username: 'demo_qa_orders', password: 'DEMO-ONLY-TEST-PASSWORD-V1' },
      },
      generateId('req'),
    );

    const cred6 = vault.createCredential(
      linCtx,
      trading.teamId,
      {
        envId: prodEnv,
        name: '知识库访问密钥',
        kind: 'api_key',
        purpose: 'WeKnora 文档检索与离线索引同步',
        ownerMembershipId: xuMem.membershipId,
        expiresAt: now + 76 * DAY,
        serviceEnvIds: [seIdMap.get('wiki:生产')!],
        payload: { secret: 'DEMO-ONLY-WEKNORA-API-KEY-V1' },
      },
      generateId('req'),
    );

    const cred7 = vault.createCredential(
      suCtx,
      trading.teamId,
      {
        envId: prodEnv,
        name: '发布机私钥',
        kind: 'ssh_key',
        purpose: 'Flydb 数据库迁移发布机只读通道私钥',
        ownerMembershipId: suMem.membershipId,
        expiresAt: null,
        serviceEnvIds: [seIdMap.get('fly:生产')!],
        payload: {
          privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nDEMO-ONLY-FAKE-KEY-MATERIAL-DO-NOT-USE\n-----END OPENSSH PRIVATE KEY-----',
          passphrase: 'DEMO-ONLY-SSH-PASSPHRASE',
        },
      },
      generateId('req'),
    );

    const cred8 = vault.createCredential(
      linCtx,
      trading.teamId,
      {
        envId: testEnv,
        name: '支付测试令牌',
        kind: 'token',
        purpose: '支付网关沙箱环境回调验签',
        ownerMembershipId: zhouMem.membershipId,
        expiresAt: now + 30 * DAY,
        serviceEnvIds: [seIdMap.get('pay:测试')!],
        payload: { secret: 'DEMO-ONLY-PAY-SANDBOX-TOKEN-V2' },
      },
      generateId('req'),
    );

    const cred9 = vault.createCredential(
      suCtx,
      trading.teamId,
      {
        envId: testEnv,
        name: '集群巡检账号',
        kind: 'password',
        purpose: '测试集群工作负载诊断与日志排查',
        ownerMembershipId: suMem.membershipId,
        expiresAt: now + 45 * DAY,
        serviceEnvIds: [seIdMap.get('kube:测试')!],
        payload: { username: 'demo_k8s_inspector', password: 'DEMO-ONLY-K8S-PASS-V2' },
      },
      generateId('req'),
    );

    // Grants respecting anti-self-grant: Su grants to Lin; Lin grants to Zhou, Chen, Xu, Lu, Su
    for (const c of [cred1, cred3, cred4, cred5, cred6, cred8]) {
      vault.createGrant(suCtx, c.id, { membershipId: linTradingMemId, action: 'reveal', expiresAt: null }, generateId('req'));
    }
    for (const c of [cred2, cred3, cred5]) {
      vault.createGrant(suCtx, c.id, { membershipId: linTradingMemId, action: 'update', expiresAt: null }, generateId('req'));
    }
    for (const c of [cred1, cred2, cred3, cred5]) {
      vault.createGrant(
        linCtx,
        c.id,
        { membershipId: zhouMem.membershipId, action: 'reveal', expiresAt: c.id === cred1.id ? now + 1 * DAY : null },
        generateId('req'),
      );
    }
    vault.createGrant(linCtx, cred2.id, { membershipId: zhouMem.membershipId, action: 'update', expiresAt: null }, generateId('req'));
    vault.createGrant(linCtx, cred5.id, { membershipId: chenMem.membershipId, action: 'reveal', expiresAt: null }, generateId('req'));
    vault.createGrant(suCtx, cred8.id, { membershipId: chenMem.membershipId, action: 'reveal', expiresAt: now + 7 * DAY }, generateId('req'));
    vault.createGrant(linCtx, cred9.id, { membershipId: chenMem.membershipId, action: 'update', expiresAt: now + 30 * DAY }, generateId('req'));
    vault.createGrant(linCtx, cred5.id, { membershipId: xuMem.membershipId, action: 'reveal', expiresAt: null }, generateId('req'));
    vault.createGrant(linCtx, cred8.id, { membershipId: xuMem.membershipId, action: 'reveal', expiresAt: null }, generateId('req'));
    for (const c of [cred4, cred7, cred9]) {
      vault.createGrant(linCtx, c.id, { membershipId: suMem.membershipId, action: 'reveal', expiresAt: null }, generateId('req'));
    }
    vault.createGrant(linCtx, cred4.id, { membershipId: suMem.membershipId, action: 'update', expiresAt: null }, generateId('req'));
    vault.createGrant(linCtx, cred7.id, { membershipId: suMem.membershipId, action: 'update', expiresAt: null }, generateId('req'));
    vault.createGrant(linCtx, cred3.id, { membershipId: luMem.membershipId, action: 'reveal', expiresAt: null }, generateId('req'));
    vault.createGrant(linCtx, cred5.id, { membershipId: luMem.membershipId, action: 'reveal', expiresAt: null }, generateId('req'));

    // Start an active rotation checklist on 对账接口密钥 (1 verified target, 1 pending target!)
    const rot = vault.createRotation(
      zhouCtx,
      cred2.id,
      { note: '季度生产对账密钥轮换：已下发至订单中心，待对账平台完成核验后停用旧值' },
      generateId('req'),
    );
    const ordersTarget = rot.targets.find((t) => t.serviceName === '订单中心');
    if (ordersTarget) {
      vault.updateRotationTarget(
        zhouCtx,
        rot.id,
        ordersTarget.id,
        { status: 'verified', note: '已灰度发布并验证对账接口 200 OK' },
        generateId('req'),
      );
    }

    // Seed favorites & recent entries for 林知远 and 陈雨桐
    const linFavKeys = [
      'orders:生产:管理后台',
      'git:通用:主入口',
      'wiki:生产:主入口',
      'fly:测试:主入口',
    ];
    for (const k of linFavKeys) {
      const id = entryIdMap.get(k);
      if (id) catalog.toggleFavorite(linCtx, id);
    }
    for (const k of ['orders:测试:运行日志', 'wiki:生产:主入口', 'graf:生产:主入口', 'git:通用:主入口', 'orders:生产:管理后台']) {
      const id = entryIdMap.get(k);
      if (id) catalog.openEntry(linCtx, id, generateId('req'));
    }
    for (const k of ['git:通用:主入口', 'orders:测试:管理后台']) {
      const id = entryIdMap.get(k);
      if (id) catalog.toggleFavorite(chenCtx, id);
    }
    const ordersProdEntry = entryIdMap.get('orders:生产:管理后台');
    if (ordersProdEntry) catalog.openEntry(zhouCtx, ordersProdEntry, generateId('req'));

    // Seed 1 active MCP connection + 1 pending MCP proposal (SR-001) + call logs
    mcp.createConnection(
      linCtx,
      trading.teamId,
      {
        clientName: 'Cursor · 本地研发助手',
        ttlHours: 72,
        allowedTools: [
          'search_services',
          'get_service',
          'check_service_status',
          'list_service_groups',
          'list_expiring_credentials',
          'propose_service',
          'get_proposal_status',
        ],
      },
      generateId('req'),
    );
    await mcp.testToolFromWeb(
      linCtx,
      trading.teamId,
      'search_services',
      { query: '订单 生产' },
      [
        'search_services',
        'get_service',
        'check_service_status',
        'list_service_groups',
        'list_expiring_credentials',
        'propose_service',
        'get_proposal_status',
      ],
      generateId('req'),
    );
    await mcp.testToolFromWeb(
      linCtx,
      trading.teamId,
      'list_expiring_credentials',
      { days: 14 },
      [
        'search_services',
        'get_service',
        'check_service_status',
        'list_service_groups',
        'list_expiring_credentials',
        'propose_service',
        'get_proposal_status',
      ],
      generateId('req'),
    );
    const propRes = await mcp.testToolFromWeb(
      zhouCtx,
      trading.teamId,
      'propose_service',
      {
        name: '发布看板',
        env: '测试',
        url: 'https://release.intra.example',
        group: '研发工具',
        description: '集成测试环境发布窗口与灰度状态实时看板（由研发助手建议登记）',
      },
      [
        'search_services',
        'get_service',
        'check_service_status',
        'list_service_groups',
        'list_expiring_credentials',
        'propose_service',
        'get_proposal_status',
      ],
      generateId('req'),
    );
    if (propRes.isError) {
      throw new Error(`seed propose_service failed: ${JSON.stringify(propRes.data)}`);
    }

    process.stdout.write('\n模拟演示数据已初始化（严禁用于真实凭据）！\n');
    process.stdout.write(`  团队: 交易研发组 (12 服务 / 9 凭据 / 7 成员 / 1 进行中轮换 / 1 待审 MCP 建议) + 平台基础设施组 (2 服务)\n`);
    process.stdout.write(`  通用测试密码: ${demoPass}\n`);
    for (const u of [lin, su, zhou, chen, xu, jiang, lu, infraLead]) {
      process.stdout.write(
        `  - ${u.displayName} (${u.username})${u.totpSecret ? ` | TOTP Base32: ${u.totpSecret}` : ' | 未绑定 TOTP'}\n`,
      );
    }
  } finally {
    appDb.close();
  }
}
