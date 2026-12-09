# 实施计划 v0.2

> **2026-12-08 本轮更新**：生命周期/恢复/并发隔离修复、198 项回归、真实 FFmpeg 与 DSH keyless 集成结果见 [readiness.md](./readiness.md)。下方保留历史阶段记录；抖音账号与 Linux 长跑仍未验收。

> 前置：[decisions.md](./decisions.md)（权威）· [architecture.md](./architecture.md) · [capability-matrix.md](./capability-matrix.md) · [configuration.md](./configuration.md)
> **阶段 = 交付顺序，不是范围裁剪。** 14 项本期范围全部落在 P1–P6 内，无「下一期再说」。

---

## 0. 本期范围 → 阶段映射

| # | 范围项 | 阶段 |
|---|---|---|
| 1 | 双账号登录与状态管理 | P1（契约/只读）→ P2（真实登录） |
| 2 | 人格系统 | P1 |
| 3 | 长期记忆 | P1 |
| 4 | 联系人关系 | P1 |
| 5 | 独立会话 | P1 |
| 6 | 私信 | P2 |
| 7 | 群聊 | P2（探针）→ P5（完整） |
| 8 | 评论区 @ 响应 | P2（Avatar 侧）→ P4（Owner 侧） |
| 9 | 主人被 @ 协助回复 | P4 |
| 10 | 主人作品评论管理 | P4 |
| 11 | 视频抽帧 + DeepSeek 视觉理解 | P3 |
| 12 | 独立开关与触发规则 | P1 |
| 13 | Web 管理界面 | P1（骨架）→ P5（全量） |
| 14 | 事件持久化/去重/恢复 | P1（去重）→ P2（补偿）→ P6（加固） |

---

## 1. 阶段与出口标准

| 阶段 | 内容 | 出口标准（不达标不进下一阶段） | 依赖门 |
|---|---|---|---|
| **P1** | 骨架、配置、存储、Channel 契约、Mock 双账号、策略、调度、审计、UI 骨架 | Mock 下演示：双账号事件进同一总线且去重；Owner 发送被拒；两个联系人各自 Session；关开关即不触发；急停拦发；重启恢复 | — |
| **P2** | 真实登录（双 Profile）、五 watcher 骨架、CDP 被动监听、私信读写、通知读取、群结构探针、Linux 三模式验证 | 双账号在 Linux 上同时在线 24h；被动监听机制已验证（✅ 已完成）；真实事件覆盖率有结论；群结构有报告；容器可起 | V10/V15/V12/V4 |
| **P3** | 媒体管线（ffmpeg 抽帧 + 压缩 + DSH 多模态 + 缓存） | 对真实作品问「第 N 秒画面」能答并给帧证据；无帧时拒绝作答；缓存命中不重复烧模型 | V13 |
| **P4** | Owner 通知消费、CreatorWatch、Mode D、评论线程、定向回复 | 主人作品 20 条混合评论筛选正确；定位低可信 0 误发；Owner→Avatar 跨账号回复正确 | V9/V14 |
| **P5** | 群聊完整 + UI 全量（9 页） | 群内被 @ 触发、群配置独立生效、群上下文与私信记忆隔离可验证 | V11 |
| **P6** | 长期运行：补偿、审计回溯、性能、备份 | 72h 无泄漏/无积压；断网恢复后无重复发送；审计可回答「为什么忽略这条」 | — |

---

## 2. P1 任务分解（当前执行）

| # | 任务 | 产出 | 状态 |
|---|---|---|---|
| 1.1 | 插件骨架（`name`/`inject`/`apply`，可卸载） | `src/index.ts`、`package.json`、`cordis.patch.yml` | 进行中 |
| 1.2 | 配置 schema + 默认值 + 保守合并 + 校验 | `src/config/*` | 进行中 |
| 1.3 | SQLite 与迁移（events/event_sources/tasks/sends/audit/contacts） | `src/store/*` | 进行中 |
| 1.4 | Channel 契约 + Owner 只读 + Mock Adapter | `src/channel/*` | 进行中 |
| 1.5 | 去重（四级键 + 字段补全） | `src/core/dedupe.ts` | 进行中 |
| 1.6 | 策略三件套（trigger/reply/delivery） | `src/policy/*` | 进行中 |
| 1.7 | Session 路由 + 调度（同会话串行、跨会话并发上限） | `src/runtime/*` | 进行中 |
| 1.8 | 编排：事件 → 任务 → 闸门 → 发送 → 审计 | `src/runtime/pipeline.ts` | 进行中 |
| 1.9 | 人格与记忆（P1 后半） | `src/agent/*` | 待做 |
| 1.10 | Web 面板骨架（Dashboard / Settings / Inbox） | `src/web/*` | 待做 |
| 1.11 | 测试：单测 + Mock 集成 + 重启恢复 | `test/**` | 进行中 |

---

## 3. 决策门（更新）

| 门 | 时机 | 判据 | 不通过 |
|---|---|---|---|
| G1 | P2 首日 | `ctx.im` 能否注册第三方平台（30 行探针） | 自建 ledger + 会话锁，`im-bridge` 退化 |
| G2 | P2 第 3 天 | 双 Profile 能否同时登录且互不影响（V10/V15） | 分进程/分用户目录；仍不行则降级为「Owner 与 Avatar 分时复用」并如实告知（**这会削弱 D2，需你确认**） |
| G3 | P2 第 5 天 | 被动 WS 监听是否拿到结构化事件（V12） | 退 DOM + 轮询，UI 标注延迟 |
| G4 | P2 第 7 天 | Owner 通知字段完整性（V9） | 只能「通知做触发器 + 页面补 ID」，CreatorWatch 延迟上升 |
| G5 | P3 首日 | DSH 多模态入参 + Flash 视觉（V13） | 降 metadata 级，`requireVideoUnderstanding` 场景不回复 |
| G6 | P3 结束 | 群结构探针（V11） | 群聊仅做「被 @ 才回」最小形态 |

---

## 4. 验收标准映射（28 条）

| # | 验收点 | 阶段 | 测试 |
|---|---|---|---|
| 1 | 两用户独立 Session/记忆 | P1 | `integration/mock` |
| 2 | 隔天恢复记忆 | P1 | `unit/memory` + 重启 e2e |
| 3 | 关私信后不触发 | P1 | `unit/policy/trigger` |
| 4 | 关 @ 后不触发 | P2 | 同上 |
| 5 | 仅主人 @ 时网友 @ 不触发 | P2 | 同上 |
| 6 | 开网友 @ 后按规则触发 | P2 | 同上 |
| 7 | @ 主人时协助回复 | P4 | 依赖 V9 |
| 8 | 多规则不重复回复 | P1 | 任务幂等 |
| 9 | 定位正确作品与评论 | P4 | `unit/policy/target` |
| 10 | 依画面回答 | P3 | 真实作品抽检 |
| 11 | 关监控后无任务 | P4 | `unit/policy/trigger` |
| 12 | 仅指定作品 | P4 | 配置覆盖 |
| 13 | 仅回提问类 | P4 | 分类器 |
| 14 | 跳过主人已回复 | P4 | 增量检测 |
| 15 | 不同作品不同模式 | P4 | 覆盖测试 |
| 16 | 不同联系人不同策略 | P2 | 覆盖测试 |
| 17 | UI 改配置即时生效 | P1 | 热更新 e2e |
| 18 | 急停阻止发送 | P1 | `e2e/estop` |
| 19 | 重启恢复 | P1 | `e2e/restart` |
| 20 | 断线恢复 | P2 | 故障注入 |
| 21 | 重复事件不重复发送 | P2 | 发送幂等 |
| 22 | 私信不泄漏到公开 | P1 | scope 测试 |
| 23 | 提示词注入拿不到权限 | P1 | 红队用例 |
| 24 | 不能理解不编造 | P3 | 缺证据 case |
| 25 | 目标不确定不发送 | P4 | `confidence=low` |
| 26 | 可审核/暂停/接管 | P1 | UI e2e |
| 27 | 未授权只 Mock/Dry-run | P1 | 出厂断言 |
| 28 | 缺能力 UI 显示不可用 | P1 | Registry 一致性 |
| 29 | **双账号同时在线** | P2 | V10 报告 |
| 30 | **Owner 收到 → Avatar 发送** | P4 | 跨账号 e2e |
| 31 | **Owner 不可发送** | P1 | 只读通道断言 |
| 32 | **群聊被 @ 触发 + 记忆隔离** | P5 | 群 e2e |

> 29–32 为 D2/D6 新增验收，原 28 条不变。

---

## 5. 风险登记册

| 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|
| 双 Profile 同时在线被平台判定异常 | 中 | 高 | 独立指纹/独立进程/低频；观察期只读 |
| Owner 通知不含 ID（V9 失败） | 中高 | 中 | 通知做触发器 + 页面补查；如实标注延迟 |
| 被动 WS 监听拿不到明文（V12 失败） | 中 | 中 | DOM/轮询兜底，不宣称实时 |
| 群聊结构不稳（V11 失败） | 中 | 中 | 群聊降级为最小形态 |
| DSH alpha API 变更 | 高 | 高 | `im-bridge` 单点隔离；锁版本 |
| 页面改版 | 高 | 高 | 选择器集中在 `selectors.ts` |
| 无 License 参考污染 | 中 | 高 | 合规基线 + review 检查项 |

---

## 6. 当前 PR 序列（正在执行）

1. **PR-1** 骨架：`package.json` + `cordis.patch.yml` + `src/index.ts`（可被 DSH 加载，缺服务不崩）
2. **PR-2** 配置：schema/默认值/保守合并/校验（含 10 条规则）
3. **PR-3** 存储：`node:sqlite` + 迁移 + events/tasks/sends/audit 仓储
4. **PR-4** 通道：契约 + Owner 只读 + Mock Adapter（双账号）
5. **PR-5** 编排：去重/路由/调度/三策略/审计贯通 + 测试全绿

PR-6 起进入 P2 真实接入。**在 PR-5 全绿前不写任何抖音真实通道代码。**

---

## 7. 不做

自动发布作品、自动点赞/关注、养号、批量营销；绕过验证码/风控；Owner 自动发送；为两账号各建 Agent。

---

## 8. P2 执行序列（2026-12-08 起，含人格与记忆）

> 顺序即依赖顺序。**探针先行的部分已完成 V12，其余被环境阻塞（见 [probes.md](./probes.md)）。**
> 人格与长期记忆不是「以后再说」：它们排在 PR-9/PR-10，与通道开发并行推进。

| PR | 内容 | 状态 | 交付物 |
|---|---|---|---|
| PR-6 | CDP 客户端 + 被动 WS 监听（`Network.webSocket*`） | **已完成**（真实 Chrome 验证） | `src/channel/cdp/{client,ws-observer,ws-urls}.ts`、`probes/ws-cdp-probe.ts` |
| PR-7 | 三种部署模式参数 + Docker Compose（一账号一容器） | **已完成**（未在 Linux 构建） | `src/channel/cdp/launch.ts`、`deploy/*` |
| PR-8 | 五感知器骨架 + **真实浏览器通道**（读/写/状态/抽帧） | **已完成**（Mock 验证，待真机） | `src/runtime/watchers.ts`、`src/channel/browser-adapter.ts`、`src/channel/dom/*` |
| PR-9 | **人格**：版本化存储、Prompt 构建、AI 身份声明、回滚 | **已完成**（Mock 验证） | `src/agent/persona.ts` |
| PR-10 | **长期记忆**：BM25 检索、重要性、遗忘曲线、scope 隔离 | **已完成**（Mock 验证） | `src/agent/memory.ts` |
| PR-11 | 记忆提取与人物档案（规则层） | **已完成**（Mock 验证）；LLM 二次判定待做 | `src/agent/extract.ts`、`src/agent/context.ts` |
| PR-12 | 关系与情绪（可独立关闭） | **已完成**（Mock 验证） | `src/agent/relationship.ts` |
| PR-13 | 记忆管理接口 + **单文件控制台**（6 个页签） | **已完成**（Mock 验证） | `src/web/{routes,panel}.ts` |
| PR-14 | 人物档案落库 + 两段式抽取 | **已完成**（Mock 验证） | `src/agent/{profile,extract}.ts` |
| PR-15 | ffmpeg/ffprobe 真实执行器 | **已完成**（进程语义有测，缺二进制） | `src/media/runner.ts` |

### 人格与记忆的需求对照（不允许在通道开发中被遗忘）

| 需求 | 落在哪个 PR | 现状 |
|---|---|---|
| 人格构建（结构化字段） | PR-9 | ✅ 已实现 |
| 人格 Prompt 注入（DSH `systemPrompt.variable`） | PR-9 + `index.ts` | ✅ 已接线（变量名 `aurabot_douyin_persona`） |
| 人格版本管理与回滚 | PR-9 | ✅ 已实现 |
| BM25 检索 | PR-10 | ✅ 已实现（纯 JS，零依赖） |
| 记忆重要性 | PR-10 | ✅ 已实现（`importance` 参与打分） |
| 遗忘曲线 | PR-10 | ✅ 已实现（指数衰减，可配半衰期） |
| 长期记忆提取 | PR-11 | ✅ 规则层已实现（LLM 判定待做） |
| 人物档案 | PR-11 | 部分（`profileFacts()` 已可从候选挑事实；写库聚合待做） |
| 关系记忆 | PR-12 | ✅ 已实现（affinity + 衰减 + 标签） |
| 情绪及衰减 | PR-12 | ✅ 已实现（可关，关闭返回中性） |
| 记忆管理界面 | PR-13（P5） | 接口已实现，页面待做 |

> Aurabot 的复用边界：**语义与方法借鉴**（BM25、重要性分层、遗忘曲线），代码为本项目独立实现（其 `features/memory.js` 4050 行与 QQ chatId 强耦合，直接搬会带进整条 QQ 语义）。
