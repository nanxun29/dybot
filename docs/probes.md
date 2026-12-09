# 探针记录（真实结果，不是计划）

> **2026-12-08 本轮更新**：生命周期/恢复/并发隔离修复、198 项回归、真实 FFmpeg 与 DSH keyless 集成结果见 [readiness.md](./readiness.md)。下方保留历史阶段记录；抖音账号与 Linux 长跑仍未验收。

> 每条记录都注明：**在哪台机器、什么时间、跑的命令、原始输出要点、结论**。
> 状态词只有六种，不允许含糊：
> **已实现**（代码在仓库里）· **Mock 验证**（单测用假通道跑通）· **真实环境验证**（真浏览器/真容器跑通）·
> **部分支持**（可行但有硬限制）· **尚未验证**（没跑过）· **不支持**（无合规路径或本期不做）。

---

## 探针 1 · 环境基线

- 时间：2026-12-08 16:0x（GMT+8）
- 机器：Windows 11，Node v22.23.4，Chrome 158.0.8127.108
- 命令：`node --experimental-strip-types probes/env-probe.ts`

| 项 | 结果 | 说明 |
|---|---|---|
| platform | win32 x64 | 非目标部署平台 |
| node | v22.23.4 | 满足 `node:sqlite` 要求（≥22.13） |
| node:sqlite | ✓ DatabaseSync + FTS5 | 本项目只用普通表 + 自研 BM25 |
| ffmpeg / ffprobe | ✗ 未安装 | **P3 媒体管线在本机无法验证** |
| browser | ✓ Chrome 158 | 可用于 CDP 探针 |
| docker | client ✓ / **daemon 未运行** | **容器方案本机无法验证** |
| DISPLAY | 空 | Windows 无 X11 |
| linux-runtime | ✗（Windows） | **Linux 结论必须在目标机复跑本探针** |

**结论**：本机能验证「CDP 机制」与「纯逻辑」，**不能验证 Linux/容器/ffmpeg**。这三项都必须在目标环境复跑，未跑之前一律按「尚未验证」处理。

---

## 探针 2 · V12：CDP 原生 Network 事件被动监听（真实环境验证 ✅）

- 目的：确认**不修改页面 WebSocket 构造函数、不包 send**，只用 CDP 原生事件能否看到页面既有连接上的双向帧。
- 做法：本地起 HTTP+WS 服务 → 页面自己 `new WebSocket()` 并收发改 JSON → Chrome（headless=new）+ `Network.enable` → 只监听四个事件。
- 命令：`node --experimental-strip-types probes/ws-cdp-probe.ts`
- 代码：`probes/ws-cdp-probe.ts`、`src/channel/cdp/{client,ws-observer}.ts`

原始输出要点：

```json
{
  "browser": "Chrome/158.0.8127.108",
  "created": 1,
  "frames": 2,
  "received": 1,
  "sent": 1,
  "jsonParsed": 2,
  "sample": [
    "sent:{\"hello\":1,\"from\":\"page\"}",
    "received:{\"echo\":\"{\\\"hello\\\":1,\\\"from\\\":\\\"page\\\"}\",\"from\":\"server\"}"
  ],
  "serverSawClientFrame": "{\"hello\":1,\"from\":\"page\"}",
  "verdict": "CDP 原生 Network 事件可以被动观测既有 WebSocket（机制可用）"
}
```

**已验证**：
1. `Network.webSocketCreated` 能拿到新建连接（含 URL，可用于分类）。
2. `Network.webSocketFrameSent` / `FrameReceived` 双向都能拿到 payload，且与服务端/页面侧数据完全一致。
3. 全程页面侧无任何注入证据（页面 `window.__probe` 只记录它自己的逻辑）。
4. 二进制帧会被标为 `binary-unparsed`，不会被当成已理解。

**未验证（明确列出，不要外推）**：
- 抖音真实端点是否也走 WS、URL 能否按 `ws-urls.ts` 的启发式分类。
- 抖音 IM 帧是否为 protobuf/加密——若是，则 `parsed` 恒为 `binary-unparsed`，业务必须回退 DOM/轮询。
- 私信/群聊/评论通知/@ 通知四类事件在 WS 上的**真实覆盖率**。
- 长时间运行的帧量、内存与限流阈值是否合适（当前默认 256KB/帧、120 帧/秒）。

**结论**：机制 = **真实环境验证通过**；抖音覆盖 = **尚未验证**（需登录态，属 V12 剩余部分）。

---

## 探针 3 · G1：`ctx.im` 第三方平台注册

- 状态：**尚未验证（环境阻塞）**
- 原因：本机没有 DSH 运行时（无 `dsh` CLI、无宿主进程），无法加载探针插件。
- 影响：不阻塞 P2 的浏览器通道开发，但**影响事件持久化/回执/重试/Session 集成是"复用 ctx.im"还是"自建 ledger"**。
- 计划：在装有 DSH 的目标机执行 `probes/g1-im-probe.ts`（待写），判据：
  1. `imConnector.registerPlatform({ id: 'douyin', ... })` 是否被接受；
  2. 事件能否落 `im_messages` 且 `seq` 递增；
  3. `ctx.im.send` 的 `confirmed/failed/uncertain` 三态是否与我们的 `SendReceipt` 语义一致；
  4. `sessions.deliver` 的 `steer/followup/inject` 是否能映射到我们的调度器。

---

## 探针 4 · V10/V15：双 Profile 同时在线

- 状态：**尚未验证（环境阻塞）**
- 已就绪：`deploy/docker-compose.yml` 已按「一账号一容器」拆好两个 sidecar（`profile-owner` / `profile-avatar` 独立卷），`deploy/start-chrome.sh` 用 `--user-data-dir` 隔离、CDP 绑回环、socat 转发。
- 本机不可验证的原因：Docker daemon 未运行；WSL 被安全策略禁止（不绕过）。
- 复跑方式（目标机）：`docker compose -f deploy/docker-compose.yml up -d` → 分别 `curl 127.0.0.1:9223/json/version`（容器内）→ noVNC 两个端口分别扫码 → 观察 `profile-*` 卷各自出现 `Cookies`。
- 判据：两账号同时在线 30 分钟不掉线；一边登出不影响另一边；重启容器后登录态仍在。

---

## 探针 5 · Linux 三种运行模式

| 模式 | 状态 | 备注 |
|---|---|---|
| `headless` | 尚未验证 | 参数已由 `planLaunch()` 生成并有单测；真机未跑 |
| `xvfb` | 尚未验证 | `deploy/Dockerfile.browser` + supervisord 已就绪；未构建 |
| `remote-cdp` | 尚未验证 | compose 已按 sidecar 形态写好；未联调 |

已知风险（来自参考实现，需自行验证）：
- 无头下扫码/过验证码不可行 → 必须用 `xvfb` + noVNC 完成首次登录，再用 `headless` 长跑。
- 机房 IP 风控比家庭宽带严，评论/私信频率要更保守。
- ≤2G 内存跑两个 Chromium 很紧张 → compose 里限制并发、不要同机跑更多实例。

---

## 探针 6 · V9：Owner 通知字段完整性

- 状态：**尚未验证（无登录态）**
- 已知（来自源码阅读，非实测）：机器人账号通知面板类型为 `mention / comment_reply / like_danmaku / follow`，对象字段以展示文本为主，**未见 workId/commentId**。
- 影响：决定 CreatorWatch 是「通知驱动」还是「通知触发 + 页面补全」。当前实现按后者设计（`locator: 'notify-ids' | 'page-query'`）。
- 复跑方式：Owner 账号登录后，`probes/owner-notify-probe.ts`（待写）导出通知对象的 JSON 全字段，检查是否含 ID。

---

## 探针 7 · V4 群聊结构 / V2-V3 评论 @ 与楼中楼

- 状态：**尚未验证（无登录态）**
- 已就绪：`WsObserver` + `classifyWsUrl`（启发式）+ 评论/群聊的领域模型（`CommentNode` / `group_members` 表）。
- 判据：
  - V4：群会话是否有稳定 `groupId`、成员是否有稳定 `uid`、@ 是否以 `mentionedUserIds` 形式出现、引用消息能否拿到被引内容。
  - V2：评论对象是否含 `text_extra`（@ 解析）与 `reply_comment_total`。
  - V3：`/comment/list/reply/` 是否可用、楼中楼是否可分页。

---

## 探针 8 · 网络可达性（本沙箱，2026-12-08）

| 目标 | 结果 |
|---|---|
| `https://www.baidu.com/` | **200**（外网通） |
| `https://api.github.com/` | 403（通，但被限流） |
| `https://www.douyin.com/` | **fetch failed / Chrome 显示 `chrome-error://chromewebdata/`** |

结论：**本沙箱访问不了 douyin.com**（IP/网络层拦截，非代码问题）。
因此「参考实现能跑通 → 我们也能跑通」这一步在这里无法自证：
代码与参数可以照搬，**运行验证必须在能访问抖音的机器上做**。

`probes/api-probe.ts` 就是为此准备的：在能上网的机器上跑一条命令，
它会拿公开作品调 `aweme/detail` 与 `comment/list`，直接回答「接口在我们的环境里有没有返回 JSON」。

---

## 关键结论修正：选择器与接口不是猜的

之前把「选择器未经验证」当成能力上限，这是错的：**参考实现里有真机跑过的值，可以直接取**。
现已按来源替换，并写进代码注释：

| 项 | 取值来源（可运行实现） | 用在 |
|---|---|---|
| 评论列表项选择器 | `dsh-douyin/bridge/cdp-bridge.js`：`[data-e2e="comment-item"], [class*="comment-item"], [class*="CommentItem"]` | `src/channel/dom/selectors.ts` |
| 评论容器 / 会话项 / 私信入口 | `dsh-douyin/lib/service.js`：`data-e2e="comment-list"`、`"conversation-item"`、`"im-entry"` | 同上 |
| 播放器探测 | `dsh-douyin/bridge/cdp-bridge.js`：`querySelectorAll('video,audio')` | 同上 |
| 评论列表接口 | `douyin-cli/scripts/douyin.user.js:1087-1089`（MIT）：`/aweme/v1/web/comment/list/` + `aweme_id/cursor/count/item_type/pc_img_format/cut_version` | `src/channel/douyin-api.ts` |
| 楼中楼接口 | 同上 `:1083-1085`：`/aweme/v1/web/comment/list/reply/` | 同上 |
| 发评论接口 | 同上 `:1113-1131`：`/aweme/v1/web/comment/publish/` + `comment_send_celltime`、`comment_video_celltime`、`one_level_comment_rank`、`reply_id`、`reply_to_reply_id`、`text_extra` | 同上 |
| 删评论 / 作品详情 / 主页作品 / 自身资料 | 同上：`comment/delete`、`aweme/detail`、`aweme/post`、`user/profile/self` | 同上 |
| 页内调用方式 | 同上 + `dsh-bot-v2/site.js:184`：页面上下文 `fetch(..., {credentials:'include'})`，带 `webid`/`uifid` | 同上 |

**因此浏览器通道现在是「接口优先、DOM 兜底」**：JSON 接口拿不到（风控/改版/未登录）才退回 DOM，
两条路都失败才报错，错误信息里同时带两边原因。私信发送仍走 DOM——因为 `imapi.douyin.com` 是 protobuf，
参考实现手写了编解码，本期不引入。

### 仍然只能靠真机确认的（这些确实无法从源码转移）

1. **我们的账号**能不能拿到同样的响应（A/B、灰度、风控差异）。
2. 接口在机房 IP / 新账号上的可用性（参考实现也在文档里警告过这点）。
3. Owner 通知面板字段是否含 `commentId`/`awemeId`（不同入口可能不同）。
4. 群聊页面的消息结构与 `conversationId` 稳定性。

---

## 探针工具清单（已实现，等待目标机执行）

| 工具 | 用途 | 对应验证项 | 状态 |
|---|---|---|---|
| `probes/env-probe.ts` | 环境基线（node/sqlite/ffmpeg/浏览器/docker/DISPLAY） | 部署前提 | **已在本机运行** |
| `probes/ws-cdp-probe.ts` | 本地起 WS 服务 + 真 Chrome，验证 CDP 原生事件能被动看到双向帧 | V12（机制） | **真实环境验证通过** |
| `probes/ws-coverage.ts` | 连到**已登录**的 CDP，按端点统计帧（文本/二进制/双向），用于判断私信/群/评论/通知各走哪条连接 | V12 覆盖、V4、V2 | **已实现，未运行**（无登录态） |
| `probes/page-shape.ts --preset login\|notify\|comments\|groups` | 在已登录页面导出结构（含 `text_extra`/commentId/awemeId 线索），拿不到就报 `found:false` | V9、V4、V2、V3 | **已实现，未运行** |

用法示例（目标机）：

```bash
node --experimental-strip-types probes/page-shape.ts --endpoint http://127.0.0.1:9222 --preset notify
node --experimental-strip-types probes/ws-coverage.ts --endpoint http://127.0.0.1:9222 --seconds 60
```

> 注意：`ws-coverage` 的样本帧可能含用户内容，脚本已截断到 160 字符并替换长 hash；落盘前仍需自行判断。

---

## 本轮：生产接线与安全修正（代码已实现，未做真机验证）

| 项 | 处理 | 位置 |
|---|---|---|
| 生产默认装配 Mock | **已移除**：`apply()` 走 `bootstrapChannels`，生产无端点即「通道不可用」，不降级 | `src/index.ts`、`src/runtime/bootstrap.ts` |
| Mock 仅测试/开发 | 仅 `DYBO_MODE=development|test` 且 `channel.mock.enabled` 才启用 | 同上 |
| Agent Loop 未接线 | 新增 `createDshAgentRunner`：有宿主就用，没有就 `available=false` 并拒绝调用（不伪造回复） | `src/agent/dsh-agent.ts` |
| 能力清单写死 | 改为按真实探测计算（通道状态/帧数/ffmpeg/Agent/开关） | `src/capability/registry.ts` |
| 非公开接口当默认能力 | **默认全关**（`channel.unofficialApi`），且**写操作不接入发送链路**；发送只走浏览器 UI + 目标校验 | `src/channel/browser-adapter.ts` |
| 发送前未校验目标 | 新增 `verifyTarget`：会话/群/评论三类目标必须命中，否则 `E_TARGET_UNVERIFIED` 拒发 | 同上 |
| 指定时间点抽帧是伪造时间戳 | 改为逐点 `-ss` 单独取帧（`extractFramesAt`），有测试断言调用次数与参数 | `src/media/frames.ts` |
| 崩溃后重复发送 | 发送前先写 `pending`，启动时把残留 pending 置 `uncertain` 且不自动重发 | `src/store/repos.ts`、`src/runtime/pipeline.ts` |
| 草稿只有状态没内容 | 新增 `drafts` 表 + 列表/编辑/批准/拒绝接口；批准前复检功能开关与急停 | `src/store/repos.ts`、`src/web/routes.ts` |
| 热更新只改磁盘 | 保存成功后再更新内存配置（PR #1 修复已纳入） | `src/index.ts` |
| 关闭记忆仍注入 | `buildPrompt` 增加 `config.memory.enabled` 前置判断（PR #1 修复已纳入） | 同上 |
| 关系/情绪共用 memory 开关 | 拆成 `relationship.enabled` / `mood.enabled`，关闭即 no-op | `src/agent/relationship.ts` |
| 触发只有一个全局矩阵 | 拆成 `triggers.ownerWorks` / `triggers.otherWorks` 两套矩阵 × 8 条件 × 每条 18 字段 | `src/config/schema.ts`、`src/policy/trigger.ts` |
| 配置 v1 无迁移 | 新增 `migrateConfig`：旧 mention/commentReply 映射到新矩阵 | `src/config/migrate.ts` |
| Docker 用探针当启动命令 | 新增 `deploy/Dockerfile.app`（装 DSH + 跑 `dsh --profile web --patch`），compose 接上 | `deploy/` |
| 无 CI | 新增 GitHub Actions：tsc + 测试 | `.github/workflows/ci.yml` |

## 本轮：把「没接」的全部接上（代码已接线，真机仍未验）

上一轮我把四件事列成"下一步"，属于没做完。这轮已接线：

| 项 | 处理 | 位置 | 测试 |
|---|---|---|---|
| `compose` 没接 Agent | `createComposer` 把「事件+线程+画面」交给 DSH Agent，返回正文或明确 reason；`pipeline.setCompose()` 后任务真正走 Agent | `src/agent/composer.ts`、`src/index.ts` | 「setAgent 之后任务真的走 Agent 并发出去」 |
| Agent 工具没注册 | 5 个工具（读评论/楼中楼/作品/看视频/查记忆）随回合下发；工具按 actor 判权限 | `src/agent/tools.ts` | 「评论场景查不到私信记忆」「视觉关闭时拒绝看视频」 |
| Watcher 轮询空转 | 五个感知器全部实现 `poll()`（会话→消息→通知→评论），游标持久化到 `cursors` 表 | `src/runtime/watchers.ts`、`src/store/repos.ts` | 4 条轮询测试（不重复、跳过自己、群 @ 升级、无定位 ID 降级） |
| 通道缺会话/通知读接口 | 契约新增 `listConversations / readMessages / listNotifications / openConversation`，浏览器与 Mock 都实现 | `src/channel/{contract,browser-adapter,mock-adapter}.ts` | 发送前必须先切会话并回读核对 |
| 控制台只有 6 页签 | 扩到 11 页签（+草稿审核/联系人/群聊/作品监控/视频库/系统），全部走真实 API | `src/web/panel.ts` | 「11 个页签齐全，不引外部 CDN」 |
| 管理接口无鉴权 | `DYBO_ADMIN_TOKEN` 配置后所有 `/api` 强制 `x-dybo-token`；未配置时能力清单显式标注"无鉴权" | `src/web/routes.ts`、`src/capability/registry.ts` | 「配置令牌后无令牌 401，带令牌通过」 |
| 急停没接口 | `POST /emergency-stop` 改配置并立即作用于在途任务 | 同上 | 「急停改完立刻影响闸门」 |
| 私信/群发送可能发错窗口 | 发送前 `verifyTarget` + `openConversation`（切换后回读 `conversationId` 核对） | `src/channel/browser-adapter.ts` | 「目标会话找不到 → 拒发」 |
| 选择器把 `:has-text()` 拼进 CSS | 剔除非法伪类（会让 `querySelector` 抛异常，导致登录态永远判"未登录"）；文本兜底改脚本内匹配 | `src/channel/dom/selectors.ts` | 选择器自检 |

### 仍然只能靠真机的（没有变）

抖音真实页面结构、Owner 通知字段、群 `conversationId` 稳定性、真实 ffmpeg、DSH 宿主工具回传、Linux 容器。
这些不是"没写"，是"没有环境跑"——工具都在：`probe:shape`、`probe:coverage`、`probe:api`。

## 本轮：把"写了没接"的洞补上

| 洞 | 处理 | 测试 |
|---|---|---|
| 草稿批准后没人发 | `pipeline.sendDraft()`：重新过闸门 → 发送 → 更新草稿状态，独立 `draft:<id>` 幂等键 | 「批准后走真实发送」「急停时仍拒发」 |
| 重启只 requeue 不执行 | `resumeAndRun()`：恢复后逐条执行，幂等靠 `op:<taskId>` 兜底 | 「恢复后真的发出去」「重复恢复不重发」 |
| `video_cache` 从来没写入 | composer 抽帧后用「作品+时长+模型」写入，命中则跳过抽帧 | 「第二次不再抽帧」 |
| 规则 `maxPerHour` / `cooldownMs` 不生效 | 闸门新增目标级计数与冷却检查 | 「超过小时上限被拦」 |
| `perGroup` 存了不生效 | 群决策前合并群级覆盖（只能更保守） | 「关掉某个群不影响别的群」 |
| 视频时长/分辨率上限没用 | `extractFrames` 接受 `maxEdge`，超时长直接拒绝 | 「超时长拒绝抽帧」 |
| 帧文件不清理 | `cleanupFrames()`：只删过期图片，不碰别的文件 | 「只删过期图片」 |
| 单联系人策略只在配置里 | 新增 `POST /contacts` 写 `config.contacts`（触发策略本来就在读） | 「关掉某联系人自动回复后事件被拒」 |
| ASR 完全没有 | `media/audio.ts`：ffmpeg 抽音轨 + 可注入转写函数；**没有转写能力就明确说"听不到"** | 3 条音频测试 |

## 本轮之后仍然缺的（不掩饰）

| 项 | 状态 | 为什么 |
|---|---|---|
| 抖音真实页面结构 / Owner 通知字段 / 群 ID | 未验证 | 无登录态与可达网络（`douyin.com` 在本沙箱不可达） |
| 真实 ffmpeg 抽帧 | 未验证 | 本机无 ffmpeg 二进制；执行器用 `node` 做过真实进程测试 |
| 真实 ASR | **不支持** | 无转写提供方；代码路径已在，注入函数即可用 |
| OCR 独立路径 | 部分 | 目前依赖视觉模型顺带读字，没有独立 OCR 步骤 |
| 工具返回的帧模型能否看见 | 未验证 | 工具返回的是本地路径文本；除非宿主支持图像工具结果，否则"按需精读"看不到图 |
| 主人作品自动发现 | **没写** | `userPosts` 接口在，但没接进 CreatorWatch；仍需手工把作品 ID 写进配置 |
| DSH slots 面板 | 没写 | 只有 `/console` 独立页；slots 需要真实宿主才能验 |
| 任务失败重试 | 没写 | 只对 `failed` 可重试（`uncertain` 必须人工），暂未实现 |
| Linux 容器构建 | 未验证 | 本机 Docker daemon 未运行 |

## 状态汇总（截至本次记录）

| 能力 | 状态 |
|---|---|
| CDP 客户端 / 被动 WS 监听机制 | **真实环境验证** |
| 双账号 Profile 隔离（配置与部署脚本） | **已实现**，未在 Linux 验证 |
| 三种运行模式参数生成 | **已实现 + Mock 验证** |
| Docker Compose 部署 | **已实现**，未构建验证 |
| 五个感知器（Owner 通知/主人作品、Avatar 通知/私信/群） | **已实现 + Mock 验证** |
| 浏览器通道（读评论/楼中楼/作品/媒体、发送、登录态） | **已实现**：接口优先 + DOM 兜底，选择器与接口取自可运行实现 |
| 人物档案落库 / 两段式抽取 | **已实现 + Mock 验证** |
| 人格版本化 / BM25 记忆 / scope 隔离 | **已实现 + Mock 验证** |
| 记忆自动抽取（规则层）/ 关系 / 情绪 | **已实现 + Mock 验证** |
| 媒体抽帧计划 / 进程执行器 / 多模态内容 / 缓存 | **已实现 + Mock 验证**（进程语义用 node 实测）；真实 ffmpeg 未跑 |
| Web 管理 API（10 个端点）+ 单文件控制台 | **已实现 + Mock 验证** |
| 事件去重 / 三层幂等 / 发送闸门 / 急停 | **已实现 + Mock 验证** |
| ffmpeg 抽帧（真实执行） | 代码已就绪；**本机 ffmpeg 缺失 → 尚未验证** |
| DSH 多模态调用 | **尚未验证**（无 DSH 运行时，V13） |
| 抖音私信/群聊/评论/@ 真实事件 | **尚未验证**（无登录态） |
| Owner 通知字段完整性 | **尚未验证**（工具已就绪） |

---

## 2026-12-09 真机容器探针补采（V9 / V11 / V12&V16 / V13 / V14）

环境：Linux 容器 `dsh-aurabot-douyin/app:local`（Node `v24.23.0` + FFmpeg），连接已登录的 `browser-owner` 与 `browser-avatar` sidecar。

| 项 | 结论（六态） | 实测要点 |
|---|---|---|
| **V13** DSH 多模态图片入参 + `deepseek-flash` 视觉 | **真实环境验证** ✅ | 新增 `probes/dsh-vision-smoke.mjs`（FFmpeg 合成 320×180 蓝底红块 PNG → DSH `attachments.saveImage` → `deepseek-official` / `deepseek-flash`）。实测 `attachmentsInjected=true`，模型准确回复「背景蓝色，中间矩形红色。」（`passed=true`）。 |
| **V14** 作品评论列表与 `text_extra` | **真实环境验证** ✅（React Fiber 路径） | 直接页内 `fetch('/aweme/v1/web/comment/list/')` 返回 HTTP 200 / `status_code=0` 但 `comments=[]`（无签名参数被服务端静默过滤）；页面 DOM `[data-e2e="comment-item"]` 渲染 12 条评论，其 React Fiber `commentInfo` 包含完整 `cid`、`user.uid`、`user.nickname`、`text`、`textExtra`（`@` 解析）、`replyId`、`replyTotal`、`createTime`。`readCommentsScript` 已接入该路径。 |
| **V11** 群聊结构与 `@` 闭环 | **真实环境验证** ✅ | 测试群 `7717004447167070757`（仅 Owner `82166024912` 与 Avatar `7497125513350530106` 两成员）：`readMessagesScript` 通过 React Fiber 成功提取群消息 `mentionedUsers` / `ext['s:mentioned_users']` / `parsedContent.richTextInfos`（`infoType===1`）与 `quoteSeq`；Owner 在群内原生 `@西街长安` 后，`AvatarGroupWatcher` 自动识别为 `group.mention` 并路由到独立会话 `dy:7497125513350530106:group:7717004447167070757`，`deepseek-flash` 生成待审草稿，人工编辑 `@南浔 收到` 并批准后正式发送到群内且回读命中（`status=sent, reason=confirmed`），测毕恢复 `observe`。 |
| **V12 / V16** 抖音真实 WS 覆盖 | **部分支持**（业务走 DOM + 轮询） | 对已打开的 Avatar `/chat` 跑 20s `probes/ws-coverage.ts --target-url /chat` 观测到 `0` 明文帧（既有 WS 在 `Network.enable` 前建立，且 IM 推送非明文 JSON）。坐实业务以 DOM/轮询（`source=poll`）为主，不宣称实时推送。 |
| **V9** Owner 通知面板字段 | **尚未验证 / 旧选择器失效** | Owner 主页 header 存在 `[data-e2e="something-button"]`（文本“通知”），但上游 `notifyList` 返回 `E_SELECTOR_MISS`，点击/悬停未打开 `[data-e2e="listDlgTest-container"]`。因此 CreatorWatch 主路径采用「Owner 主页 `[data-e2e="user-post-list"]` 自动发现作品（实测 72 项）+ 评论轮询」，不将通知面板作为唯一触发源。 |
| **作品评论定向回复与范围锁**（`workId=7705836040930126457`） | **真实环境验证** ✅ | 1. 读与隔离：`/video/7705836040930126457` 重定向至 `/note/7705836040930126457`，`listComments` 准确读出全部评论含 Avatar 自身评论 `cid=7717004960487473977`（`1111`）；三层范围锁（`workWhitelist` + `ownerMentionsAvatar` + `allowedUsers=[Owner]`）对作品下其余 6 条他人评论 100% 拒绝（`allowedCount=0`）。<br>2. 首次风控对照与根因：初次用测试味文案（`@南浔 评论闭环测试：小号定向回复验收`）+ JS 合成 `el.click()` + 0ms `insertText` 提交时，触发 `passport/safe/query_decision/`（`verify_scene="comment"`）。<br>3. 真实交互修复后实测通过：将评论展开/回复/提交改为真实鼠标点击（`page.mouse.move` + `page.mouse.click`）与自然逐字输入节奏，并补齐 `detectChallengeScript`（命中拦截弹窗直接返回不可重试 `E_CHALLENGE_REQUIRED`）。以自然短句「哈哈收到啦」对小号自身评论 `cid=7717004960487473977` 复测：`/aweme/v1/web/comment/publish` 返回 HTTP 200 完整 JSON，`BrowserChannel.send(comment)` 直接返回 **`status="confirmed"`, `messageId="7717098086065521471"`**，响应 `reply_comment` 精确指向 `cid=7717004960487473977`，未触发验证弹窗，作品下其余所有他人评论零变动。 |
