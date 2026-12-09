# dsh-aurabot-douyin

基于 DeepSeek Harness 的抖音 AI 社交分身：**双账号感知**（Owner 只读 + Avatar 执行）、独立人格、长期记忆、视频理解、可配置自动化。

> **当前状态：运行时修复与 DSH 无密钥联调已通过；抖音双账号真机验收待完成。**
> 已实现：双账号事件总线 + 五感知器、**真实浏览器通道**（读评论/楼中楼/作品/媒体、发送并回读校验）、
> 人格版本化、BM25 长期记忆 + 规则/模型两段式抽取 + 人物档案、关系与情绪、
> CDP 被动 WebSocket 监听、ffmpeg 执行器、媒体缓存、**10 个管理接口 + 单文件控制台**、
> Linux 三模式 + Docker Compose。
> **198 个测试全绿，`tsc --noEmit` 零错误。**
> 生产模式**不再装配 Mock**：没有 CDP 端点即判定通道不可用；Agent 缺失时任务停在 awaiting_agent，不伪造回复。
> **Agent 已接进编排**（composer + 5 个工具），**五个 Watcher 已实现真实轮询并有持久游标**，控制台 11 页签，管理接口支持令牌鉴权。
> 仍需真机：抖音页面选择器、Owner 通知字段、群结构、真实 ffmpeg、DSH 宿主、Linux 容器（见 [`docs/probes.md`](docs/probes.md)）。

原生 DSH 需要设置 `DYBO_AGENT_PROVIDER`、`DYBO_AGENT_MODEL`。本轮实测记录及真机步骤见 [`docs/readiness.md`](docs/readiness.md)。插件卸载应 `await dispose()`，以等待在途任务和连接释放。

## 权威文档

| 文档 | 作用 |
|---|---|
| [`docs/decisions.md`](docs/decisions.md) | **决策记录（ADR），最高权威**。D1–D6 与待验证项 V9–V15 |
| [`docs/research.md`](docs/research.md) | 13 个参考仓库的真实能力、许可证、可复用边界 |
| [`docs/architecture.md`](docs/architecture.md) | 双账号、五感知器、事件模型、会话键、并发与安全 |
| [`docs/capability-matrix.md`](docs/capability-matrix.md) | 每项能力的状态与原因（full/partial/unavailable/unverified） |
| [`docs/configuration.md`](docs/configuration.md) | 配置 schema、6 层优先级、校验、热更新语义 |
| [`docs/implementation-plan.md`](docs/implementation-plan.md) | 阶段出口标准、32 条验收映射、决策门 |
| [`docs/compatibility.md`](docs/compatibility.md) | 版本矩阵、部署形态、许可矩阵、已知坑 |
| [`docs/probes.md`](docs/probes.md) | **真实探针记录**（含原始输出与明确的能力边界） |
| [`deploy/README.md`](deploy/README.md) | Linux 三模式部署、一账号一容器、noVNC 登录 |

## 三条被调研推翻的原始假设

1. **不要自建事件总线/队列/会话路由。** DSH 已内建 `ctx.im`（消息落地、per-chat seq、去重、托管会话、幂等回执、`im/message` 与 `im/before-send` 瀑布）。
2. **不要把它做成 Aurabot 模块。** Aurabot 模块 API 语义绑死 `private:<QQ>` 与 OneBot 消息段，评论线程与策略引擎映射不进去。
3. **「网友 @ 主人」不是全站实时事件。** 机器人账号的通知面板只有它自己的通知；Owner 通知需独立登录 + 页面补全，且有延迟。

## 运行测试

```bash
npm install          # 仅 typescript 与 @types/node
npm test             # node --experimental-strip-types --test
npm run typecheck    # tsc --noEmit
npm run probe:media     # 真实 ffmpeg 抽帧（合成素材，不需要账号）
npm run probe:dsh -- --root <DSH源码目录>  # Node 24；需已有构建产物
npm run probe:env       # 环境基线（ffmpeg/docker/浏览器）
npm run probe:ws        # 用真实 Chrome 验证 CDP 被动监听
npm run probe:coverage  # 连已登录浏览器，统计各端点的 WS 帧（需 --endpoint/--seconds）
npm run probe:shape     # 导出通知/评论/群列表结构（--preset notify|comments|groups|login）

# 起来之后，控制台在 /console（DSH 挂载后即 <host>/console）
```

测试不需要 DSH 宿主，也不需要登录抖音——编排层对通道只有接口依赖，用 `MockChannel` 驱动。

## 代码结构（当前）

```
src/
├── types.ts              事件/账号/回执的唯一词汇表（receivedBy ≠ sendAs）
├── agent/                persona · memory · extract · relationship · context · **composer(事件→回合)** · **tools(5 个工具)**
├── channel/cdp/          CDP 客户端 · 被动 WS 监听 · URL 分类 · 启动计划
├── media/                抽帧计划 · 进程执行器 · 多模态内容 · 作品缓存
├── config/               schema · 校验（10 条规则）· 保守合并 · 读写
├── core/dedupe.ts        四级去重键 + 字段补全（只填空不覆盖）
├── store/                SQLite 迁移 + 事件/任务/发送/审计仓储
├── channel/              通道契约 · Owner 只读 · Mock · **browser-adapter(CDP+DOM)**
├── channel/dom/          选择器（唯一允许出现 CSS 的地方）· 页面脚本
├── policy/               trigger（能否入队）· reply（到哪一步）· delivery（能否发）
├── runtime/              session-key · scheduler · pipeline · watchers(五感知器) · mention
├── web/routes.ts         10 个管理接口（纯 handler）
├── web/panel.ts          单文件控制台（6 页签，零构建）
└── index.ts              DSH 插件入口（装配 + 路由注册 + Prompt 变量）
```

## 已实现的关键不变量（都有测试守着）

- **Owner 永远不能发送**：只读通道的 `send` 直接抛 `E_OWNER_READONLY`；发送闸门也会拒绝 `sendAs !== 'avatar'`。
- **急停压倒一切**：trigger 与 delivery 两处都检查，任意时刻生效。
- **低可信目标不公开回复**：`confidence='low'` 的评论/@ 事件直接拒绝，宁可不发。
- **同一事件只回一次**：事件去重 → 任务幂等 → 发送幂等，三层。
- **模式只能更保守**：全局 `draft` + 联系人 `auto` 仍是 `draft`。
- **观察模式不发送**：出厂 `observe`，只记录不回复。
- **被动监听不改造页面**：只用 CDP `Network.webSocket*` 事件，不劫持页面 `WebSocket`/`send`。
- **二进制帧不冒充已理解**：解不出来的帧标 `binary-unparsed`，业务退回 DOM/轮询。
- **记忆按 scope 物理隔离**：公开评论会话读不到任何私信记忆（检索层强制）。
- **关系/情绪关闭即 no-op**：关掉后读接口返回中性值、写接口不落库，不会偷偷影响回复。
- **只发一次**：同一事件从 Owner 通知与 Avatar 页面各到一次，合并成一条事件、一个任务。

## 许可与风险

- 本项目代码 MIT。
- 完整上游的固定提交、原始声明和逐文件校验见 [vendor/README.md](vendor/README.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 抖音未提供此类用途的官方接口；自动化操作**可能导致账号被限制或封禁**。本项目默认关闭一切自动发送，不提供绕过验证码/风控的能力。


## 完整抖音底层

默认使用完整上游桥与服务运行时，每个账号各有 main/notify/dm 独立标签页。三个仓库的全部源文件、测试和部署脚本保存在 vendor，共 1007 个文件；来源和固定提交见 [vendor/README.md](vendor/README.md)。Node 24，依赖固定在 package-lock.json。

- `npm run verify:upstreams`：逐文件校验没有裁剪或改动原始快照。
- `npm run test:upstream`：运行完整原项目回归。
- `GET /api/douyin/upstream`：管理员查看两个账号已接入的全部方法和桥命令。
- `POST /api/douyin/upstream`：管理员调用原服务，继续受 Owner 只读、当前模式、急停及原上游 confirm 门禁约束。
- `DYBO_BROWSER_BACKEND=legacy`：显式回退旧适配用于诊断；不会在上游失败时静默回退。

完整源树不等于所有功能都已真机验收；当前结果与未通过项见 [迁移记录](docs/upstream-migration.md)。
