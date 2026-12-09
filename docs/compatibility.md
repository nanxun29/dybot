> **2026-12-09 复用策略更新**：当前按用户要求保留完整上游源树，接入原运行时；下文的“只作行为规格，不复制”已被 D8 取代。先前按根目录认定 dsh-bot-v2 没有许可的结论不完整，dsh-aurabot 子目录保留 MIT LICENSE。详情见 [upstream-migration.md](./upstream-migration.md)，原始声明在 vendor 中逐一保留。

# 兼容性与许可矩阵

> **2026-12-08 本轮更新**：生命周期/恢复/并发隔离修复、198 项回归、真实 FFmpeg 与 DSH keyless 集成结果见 [readiness.md](./readiness.md)。下方保留历史阶段记录；抖音账号与 Linux 长跑仍未验收。

> 目的：把「能不能跑」「能不能抄」「跑在什么机器上」三件事一次说清，避免后期返工。
> 数据来源：`research/vendor/` 各仓库 `package.json`、`docs/`、`registry.npmjs.org`，2026-12-08。

---

## 0. 已移除的依赖

`douyin-im`（第三方私有 IM SDK）已按 D1 修订**整体移除**：不安装、不引用、不提供开关。
本文件以下内容不再包含它。

## 1. 版本矩阵

| 组件 | 版本 | 约束 | 备注 |
|---|---|---|---|
| DeepSeek Harness | `0.2.3-alpha.4` | `inject` 服务名以 `docs/architecture.zh.md` 为准 | **alpha**，破坏性变更风险高，必须隔离（架构 §3.2） |
| Node.js | `>= 22.13.0` | `node:sqlite` 的 `DatabaseSync` 在 22.13 才有 | `dsh-aurabot-qq` 要求 `>=22.13.0`；`dsh-douyin` 要求 `>=24`（它只影响该插件） |
| Aurabot（`dsh-aurabot-qq`） | `1.3.2` | 模块扩展接口 `API_VERSION = 1` | 只作人格/记忆语义参考与一次性导入源 |
| Playwright | 由浏览器 Adapter 决定 | 需 Chromium + CDP | `dsh-douyin` 用 `--remote-debugging-pipe`，bridge 死后无法 attach 存活进程 |
| ffmpeg / ffprobe | 系统安装，或 `DOUYIN_MEDIA_FFMPEG` 指定 | 抽帧、时长探测 | — |
| Python | 3.x + `requirements.txt` | 仅本地 whisper 需要 | `dsh-douyin-agent/media/local_whisper.py` |
| SQLite | `node:sqlite` 内置 | 单机文件库 | 记忆/事件/审计共用 |

---

## 2. 部署形态（必须支持三种，配置而不是改代码）

| 形态 | 浏览器在哪 | 传输 | 适用 | 已知限制 |
|---|---|---|---|---|
| **D1 本机**（Windows/macOS） | 本机 Chrome，`--remote-debugging-port` | 本地 CDP (ws) | 开发与个人使用 | 需专用 Profile，不能与日常浏览器混用 |
| **D2 远程桥**（NAS/小主机/Android） | 远程 Chromium | `ssh-exec` 到 CDP 桥（`dsh-douyin` 形态：`ssh -p 2222 … node client-stdin.js`） | 长期稳定运行 | 需配 key/known_hosts；`streamlocal` 在 `dsh-douyin` 里只是占位（直接 `E_BRIDGE_DOWN`，不静默回退） |

**架构要求**：三种形态共享同一个 `DouyinChannel` 契约（架构 §3.1），部署差异只体现在 `channel/*-adapter` 与配置。UI 的 System Settings 页要能切换并显示当前形态的实测状态。

---

## 3. 运行时依赖清单（按何时需要）

| 依赖 | 何时必须 | 缺失时的降级 |
|---|---|---|
| Node ≥ 22.13 | 始终 | 拒绝启动，明确报错（不要靠运行时崩） |
| Chromium / Chrome | D1/D2 | 通道不可用，UI 显示 `channel.unavailable` |
| ffmpeg + ffprobe | 视频/音频理解 | 降级到 `metadata` 级；`requireVideoUnderstanding` 场景不回复 |
| Python + whisper 模型 | 本地 ASR | 降级到云端 ASR，或 `asr: unavailable` |
| VLM API Key | 视觉理解 | 同上，不编造画面 |

---

## 4. 许可矩阵与复用结论

| 仓库 | License | 可复制代码 | 可参考行为 | 处理方式 |
|---|---|---|---|---|
| `deepseek-ai/deepseek-harness` | MIT | ✅ | ✅ | 依赖 + 引用文档 |
| `aureth-labs/dsh-aurabot-qq` | MIT | ✅ | ✅ | 人格文本导入；`API.md` / preset 写法借鉴 |
| `Kanzhenijuede/*`（2 个） | MIT | ✅ | ✅ | 借鉴最小原型形态 |
| `LockyBee/dsh-douyin-agent` | MIT | ✅ | ✅ | **抽帧/分镜/whisper 可复用**，需记 NOTICE |
| `SenuMirai/dsh-whale-douyin` | MIT | ✅ | ✅ | 参考「媒体与人格解耦」 |
| `CipherNoct/douyin-cli` | MIT | ✅ | ✅ | 参考 `reply-strategy.md`/`dedup.js`/`audit.js`，**不引入其 Bridge 服务** |
| `pcmxiao/*`、`Au-Cu/*`、`Mengtiansoul/*` | MIT | ✅ | ✅ | 参考 |
| **`muxicangxin/dsh-douyin`** | **无 LICENSE**（`package.json` 写 MIT，仓库无授权文本） | ❌ | ✅ | 只读行为规格；引用其**协议事实**（接口路径、错误码语义） |
| **`WangJiu-czy/dsh-bot-v2`** | **无** | ❌ | ✅ | 只读行为规格；不照抄文件结构与实现 |

### 4.1 「无 License」的具体执行口径

允许：
- 阅读源码理解行为，用自己的话写进 `research.md`；
- 复述公开可观察的协议事实（如 `POST /aweme/v1/web/comment/list/` 的参数、`checkCode 8610` 表示拒绝）；
- 复现其**产品行为**（黑盒等价），但不看一行抄一行。

禁止：
- 复制文件、函数体、注释、变量命名体系；
- 把其源码放到 `vendor/` 后 import；
- 在提交信息或文档里粘贴其代码片段作为「参考实现」。

### 4.2 第三方声明

新建 `THIRD_PARTY_NOTICES.md`，格式：

```
- <repo 名> (<url>) @ <commit sha>
  License: MIT
  Used: <文件列表> / <用途>
  Modified: 是/否，<改动摘要>
```

---

## 5. 已知不兼容点（会咬人的）

| # | 问题 | 影响 | 对策 |
|---|---|---|---|
| C1 | DSH 为 `0.2.3-alpha.4`，`ctx.im` 在 `packages/experimental/` | 上游一改，业务全崩 | 所有 `ctx.im` 调用收敛到 `channel/im-bridge.ts` |
| C2 | `ctx.im` 的 adapter 契约可能只面向 Satori | V1 可能失败 | 30 行探针先验（见 implementation-plan G1）；失败即走自建 ledger |
| C5 | `dsh-douyin` 传输只实现 `ssh-exec` | 想在 Windows 本机跑远程桥要装 ssh 客户端与 key | D1 走本地 CDP，不依赖它 |
| C6 | 抖音「热门排序」评论列表定位不到旧评论 | 无法回复历史评论 | 产品上限制「1 小时内」，UI 明示 |
| C7 | 同一浏览器页面被多任务争用 | 评论读到一半被导航走 | 单飞锁 + tab 职责分离（feed/notify/dm 各一） |
| C8 | 通知面板必须打开才能读 | 读取本身改变已读状态 | 只在角标/网络真变化时开一次，读完即关（照 `dsh-douyin` 做法） |
| C9 | Aurabot 数据在 `~/.dsh/plugins-data/aurabot/` 无导出接口 | 记忆迁移只能读文件 | 导入器单独模块，随上游变更只改它 |

---

## 6. 平台条款与账号风险（必须写进 README 与首次启动向导）

1. 抖音未提供官方开放平台接口给此类用途；本项目所依赖的均为**网页/客户端行为**，随时可能失效。
2. 使用机器人账号自动化操作**可能触发风控、限制或封禁**，风险由使用者承担。
3. 默认关闭一切自动发送；出厂 `Observe`。
4. 不提供任何绕过验证码、风控、设备指纹的能力。
5. 协议通道（私有 IM SDK）已按 [decisions.md](./decisions.md) D1 移除，本项目不存在该依赖。
