# AstrBot 兼容修复最终验收（T5）

- 工作目录：`/opt/module/project/dsh-bot-v2/dsh-aurabot`；T5 attempt：`compatibility-accept-1`。
- 只读核实：开始时 `git status --short` 显示大量已修改/未跟踪文件（45 tracked 修改及大量新增模块/测试/文档；手机桥仓也有既有改动）。未清理、覆盖或恢复任何内容。报告为本任务唯一新增文件。
- 未安装依赖、未连接 QQ/手机/运行实例、未外发。anti-bot 测试确认源码内置注册，不代表生产实例开关已开启。所有真实运行目标仍为 `WAITING_TARGETS`。

## 测试结果

| 验收项 | 命令 | 结果 | 计数 / 说明 |
|---|---|---:|---|
| T1 | `node --test test/phone-control.test.js test/imagegen-blocks.test.js` | exit 0 | 10/10 pass，0 fail |
| T2（用户指定 91 项） | `node --test test/livingmemory-adapter.test.js test/self-learning.test.js test/memory-simulation.test.js test/im-adapters.test.js test/im-isolation.test.js test/im-memory-scope.test.js test/memory-dynamics.test.js test/memory-lifecycle.test.js` | exit 0 | 91/91 pass，0 fail |
| T3 | `node --test test/virtual-life.test.js` | exit 0 | 8/8 pass，0 fail |
| T4 | `node --test test/parser-compat.test.js test/anti-bot.test.js` | exit 0 | 10/10 pass，0 fail |
| E2E 独立复跑 | `node --test test/e2e.test.js` | exit 1 | 56 tests：54 pass、2 fail、0 cancelled。失败为 TTS 两项，见下文 |
| 全量套件 | `npm test`（脚本：`node --test "test/**/*.test.js"`） | **运行被 SIGTERM 中断；无完整退出码** | 中断时 node 汇总：709 tests、696 pass、12 fail、1 cancelled；已运行时长 892071.69 ms。不得视为完成或通过 |
| 记忆既有失败复跑 | `node --test test/memory.test.js` | exit 1 | 14 tests：12 pass、2 fail，失败栈和差异见下文 |
| recall-eval 既有失败复跑 | `node --test test/memory-recall-eval.test.js` | exit 1 | 38 tests：35 pass、3 fail；两条负例各召回 3 条，最后总计 `falseRecalls=6`；跨账号/群组泄漏断言通过 |
| 应用仓 diff whitespace | `git diff --check` | exit 0 | 无输出/错误 |
| 手机桥仓 diff whitespace | `cd /opt/module/project/dsh-bot-v2/astrbot_phone_control && git diff --check` | exit 0 | 无输出/错误 |
| 手机桥测试 | `python3 -m pytest -q tests/test_aurabot_bridge.py`（手机桥仓 cwd） | exit 0 | 4 passed in 0.02s |
| 手机桥语法 | `python3 -m py_compile core/plugin/observability.py tests/test_aurabot_bridge.py`（手机桥仓 cwd） | exit 0 | 通过 |

### 已知失败逐项分类（按实际栈，不将失败统称为旧基线）

- `test/memory.test.js:109`：预期 `contextFor` 无条件含“你最近做过的事：刚才给主人唱了《小幸运》”，实际只含当前对象相处经验与说话方式。测试先以无 chat 上下文写入事件，再查询 `private:10000001`；现行会话/人格可见性隔离不把无归属事件注入该会话。是**旧测试前置条件与隔离语义冲突**的强证据；无干净基线对照，仍不能断言是本轮引入。
- `test/memory.test.js:146`：行 155 期望用户 `30000003` 的上下文出现 `[今天] [阿花] 阿花`。实际没有该文本；fixture 是未显式绑定的旧记忆/范围，而当前记忆读取按当前聊天范围过滤。与上一失败属相近的**fixture scope 过时候选**，但该断言也覆盖“最近回忆/日志是否记录”的行为，需调整 fixture 后重测才能排除真实逻辑缺陷；本次不改非 owned 测试/业务代码。
- `test/memory-recall-eval.test.js`：基准自述为“synthetic lexical-recall benchmark”，两个“无关”负例实际与干扰记忆词项重合（“保险柜/黑曜石/密码/编号”及“珊瑚礁/行动/集合/编号”），各返回 3 个词面相似命中，总 `falseRecalls=6`；全 30 个正例 Recall@1=1、Recall@3=1、MRR=1、跨账号及群隔离泄漏为 0、细节泄露为 0。该失败是**负例设计与词法检索目标不相容/过时的零召回期望**的强证据，不是 scope 泄漏证据；修正负例或把断言改成不可见记录无召回后才能重建基线。本次未改测试。
- E2E 两个语音案例：`test/e2e.test.js:511` / `:626` 分别在 :513 / :629 超时（`Error: 等不到条件成立`，约 20.0 秒）。当前环境 `darwin arm64`；`src/voice/tts.js` 声明本地 Windows `System.Speech` fallback 仅 Windows 可用，非 Windows 只使用已安装的 edge-tts / 本地 TTS 配置。T4记录测试配置 engine=windows。证据支持**环境/配置不支持该 Windows TTS 路径**，但没有在本轮启动语音服务或用平台适配配置复测，不能判定修复引入或断言基线已确认。
- 全量运行观察到另 8 项类/用例失败：`test/astrbot-compat.test.js:20` setup 的 mock `api` 缺 `rule()`（实现 setup 在 index.js:118 调用，最像旧测试适配器未跟随 API）；`test/im-hub.test.js` 有 pending promise（891724ms 后 Node 报事件循环结束）；`test/paintings.test.js:53` Windows 路径期望在 Darwin 下被拒绝但实际返回 `C:\Windows\x.png`；`test/song.test.js:57`、`:142` 对旧错误文本/安装错误的期望与实际返回不一致；`test/vision-capability.test.js:94` 期望图片提示但实际上下文只有“你现在的”未知词提示和关系状态。它们均非本次有权改动范围；前两者分别为明显测试 mock 契约不完整及 promise 未决，路径项具平台条件迹象，其他失败需单独复现才可区分陈旧期望与行为回归。全量中断意味着结果可能不完整。

## 15 项审计矩阵

“测试覆盖”均指本轮可见的自动化测试；测试通过不等同真实平台接通。

| # | 审计项 | 验收状态 | 测试/证据与缺口 |
|---:|---|---|---|
| 1 | 手机工具/help renderer 丢失结果与图片内容块 | 修复；定向覆盖通过 | T1 10/10；默认 renderer 可呈现 manifest、result 文本、受限 image content。host 结构仅以 Node 侧结果块测试静态核对，未在真实 DSH 模型接收 image block 验证。 |
| 2 | 手机附件双向传输 | 部分覆盖；明确 unsupported | bridge 仅回传 `event.sent` 可序列化内容；认证、管理员权限、请求体 256KB、actor/conversation 限长、工具名/参数校验及远端绝对路径过滤可见。入站附件 `get_messages()=[]`，发送附件无 Aurabot 通道，显式标记 unsupported；不可宣称附件贯通。bridge actor 仍来自认证请求体，不能把 bearer 身份等同于已验证 QQ 用户身份。 |
| 3 | anti-bot 缺少应用注册 | 源码接线修复；运行态待验 | `BUILTINS` 有且仅有一个内置 anti-bot，位于 parser 前；T4 相关测试通过。默认 settings enabled=true 是默认值，不代表线上实例安装/启用状态；无真实实例确认。 |
| 4 | 传统 QQ 记忆会话/persona 隔离 | 修复；定向测试通过 | T2 91/91；scope、persona filter 与工具调用透传可见。`memory.test.js` 两项旧 fixture 仍失败，需按真实 session/persona 重新设 fixture；不以测试通过掩盖共享路径风险。 |
| 5 | LivingMemory 来源回读、深读、forget 与结构化字段 | 部分覆盖；无源记录明确 unsupported | T2 91/91 包含对应适配器测试；key facts/topics/sentiment、来源引用回读、可见范围 forget 有代码路径。若旧记录无持久 `sourceRefs`，返回 `SOURCE_UNAVAILABLE/unsupported`，不能从真实 QQ 历史回溯。自动审核/其他上游工具不因此全覆盖。 |
| 6 | self-learning 从入站采样和自动批处理 | 修复但默认关闭；定向覆盖通过 | T2 91/91；仅 enabled 后记录有效入站并按阈值生成 pending，批准后才注入；无人批准不自动生效。运行实例默认关闭，必须真实设置核验。 |
| 7 | self-learning persona 隔离 | 修复；定向覆盖通过 | chatId+persona 哈希用于样本/审核/上下文，T2 91/91。无运行态审计。 |
| 8 | parser 上游平台与媒体解析/交付 | 部分适配，明确缺口 | 仅 B站/抖音既有 watch 摘要，T4 parser 测试通过；其他平台 providers、原生 ParseResult、视频/图集/音频下载及附件发送仍 unsupported。上游其他平台插件源码存在不代表 Aurabot 接通。 |
| 9 | parser 重复链接吞掉正常新请求 | 修复；定向覆盖通过 | 完全相同正文才 claim；同 URL 新问题返回 false 继续正常回复；T4 10/10。 |
| 10 | parser @他 bot 与多 bot/会话仲裁 | 部分修复 | 可靠 raw OneBot @ 数据明确指向别的 bot 时旁路，相关测试通过；未发现来源的 emoji 仲裁或每会话开关，配置为全局 settings。多 bot 自动选胜者仍 gap。 |
| 11 | virtual-life 人格日程隔离与旧 state | 修复；定向覆盖通过 | T3 8/8；稳定 persona ID+date，已知 persona 迁移旧 date-only state，未知身份隔到 legacy 并只读查看。测试覆盖旧、新及未知身份，但无真实用户状态文件迁移演练。 |
| 12 | virtual-life 长周期规划/审批/历史连续性 | 部分实现，仍有明确 gap | 近 7 日同人格历史输入已实现；Aurabot 已新增人格隔离的长期阶段校验、导入/模型生成草稿、主人批准/拒绝、阶段约束/固定安排/里程碑注入、阶段查询和显式开启的自动续期。定向虚拟人生测试 12/12 通过。仍缺图片审批 UI 与节假日日历；当前不宣称全功能等价。 |
| 13 | availability 驱动回复等待与主动日程消息 | 首阶段已接入；保留上游差异 | 新增 `reply/delay` filter，在 hub pending flush、busy/steer 判断后运行；固定等待期间 pending 仍保留，后续消息继续合并；每批只计算一次，提供 settle/cancel 与卸载结算。虚拟人生默认关闭；low/normal/blocked 延迟分别为 45s/10s/到当前时段结束，统一受 max cap 限制。日程 schema 支持最多 8 个带时间、意图和 audience 的主动窗口；`proactive-chat` 显式开启联动后，按窗口 audience、5 分钟触发期、窗口数预算、单会话/窗口每日去重调度，并沿用白名单、静默时间、间隔和未回复暂停；窗口发送标记持久化。22 项专项测试通过。仍缺上游窗口延迟/补偿策略、生成时按各类会话分别配额的预算奖励与图片审核等完整流程。 |
| 14 | virtual-life.enabled=false 后仍注入/查询 | 修复；定向覆盖通过 | 关闭时 context 与 query tool 隐藏/为空；历史命令保留只读。T3 8/8。 |
| 15 | hub 群回复截断、out activity 与实发不一致 | 部分修复；隔离测试通过，整体仍有风险 | 文本合并保留尾项、媒体保序；确认 receipt 后只记 deliveredItems，self-learning 只消费 deliveredReply；e2e 新增相关案例通过。`confirmedSend` 接受 `message_id` 存在作为确认；跨平台返回对象语义不一，且 adapter 的确认标准须逐平台核实。全量其他失败及 voice 失败不构成该项回归证据。 |

## 只读代码评审风险与未核实冲突

1. **T1 host image renderer / bridge**：Aurabot renderer 输出 `{type:'image', data:Uint8Array, mediaType}`，与本仓已有 image tool 的块形态一致；未对 host `@deepseek-ai/dsh-tools` 的实际接收/序列化做运行时契约验证。图片分别有传输大小上限，错误不把路径作为本机文件。桥接以 >=32 字符 bearer 常量时间比较并调用 `check_admin_permission`，但 `actor` 是同一调用方请求体字段；若该 token 在多个用户/服务间共享，则审计身份不能证明 actor 真实来源。入站消息附件和主动发送附件明确 unsupported，属边界不是已接通能力。
2. **T2 传统 QQ 隔离**：`memoryScopeFor` 为传统 chatId 建 `legacy-conversation`，`scopeOf` 叠加当前 persona，读取前 `memoryVisible` 检查 persona/会话；工具均传原 chat 对象。指定跨 chat/persona 测试通过。残余冲突：无 chatId / 无 scope 的旧 panel/import 与旧记录读取策略、`memory.test.js` 老无范围 fixture 仍需逐一明确迁移语义；本轮不能以既有失败仅称“陈旧断言”略过。
3. **T3 state migration / switch**：仅在 `setup` 时将 `byDate`/`requirements` 迁移到启动时可识别的 persona；否则放入 legacy。后续若 config 在进程运行期间切 persona，新读写依靠 dynamic persona bucket，但启动迁移只发生一次。测试覆盖静态旧态及 persona 变化隔离，未验证真实运行中的切换时序、重复迁移/异常损坏文件及 host config 更新顺序。关闭开关停止上下文/工具，但只读 command 继续可见旧历史，属于显式例外。
4. **T4 parser promise / normal reply / delivery**：parser 对 `watch`、`api.reply` 使用 `await`，发送摘要后返回 false，因此 hook 顺序上正常模型处理发生在摘要操作结算之后，没有发现明显的 promise 未等待竞态；但 `api.reply` 走直发 `sendText` 而不经统一 `deliver`/reply-items/out activity，接收失败是否准确确认、摘要与正常 bot 答复两条消息的产品语义仍需目标端验证。parser 与 anti-bot 顺序为 anti-bot 先于 parser；anti-bot 命中并确认 `api.reply` 后返回 true 会接管，不进入 parser/正常回复。两者都依赖 hook 顺序及该 receipt truthiness，需确认所有 OneBot receipt 的一致性。
5. **T4 group cap / out receipt**：文本>3 合并；媒体保留顺序且媒体超 3 明确允许超限。发送中途非 IM 普通 reply 若无成功 receipt，剩余 item 仍继续发送但 activity 仅记确认项；IM 路径要求每项 `status==='confirmed'`，两者标准不完全一致。`confirmedSend` 对任意 `message_id !== undefined` 放行，包括 null/0 等值；平台 sendImage/sendSticker/sendVoice 返回对象形状差异需要实机矩阵确认。`poke` receipt 目前不进入可确认 delivery。parser 直发旁路不纳入 delivered receipt/学习轨迹。均列为需目标验证的残余冲突风险，而非静态确认故障。

## 结论与交付状态

定向 T1–T4 测试与手机 bridge 4 项通过，两个仓的 `git diff --check` 及 Python 编译通过；e2e 仍有 2 项 TTS 失败。记忆两组旧失败已独立复跑并定位到具体 scope/负例问题，未改未 owned 文件。全量 `npm test` 被 SIGTERM 中断，观察汇总 696/709 pass、12 fail、1 cancelled，故本轮**未全绿，不是发布就绪验收**。源码注册、离线 fake 测试不能替代真实 QQ/设备/实例验证；所有真实链仍 `WAITING_TARGETS`。
