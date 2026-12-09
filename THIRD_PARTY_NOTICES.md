# 2026-12-09 完整上游迁移更新

用户要求抖音底层尽量完整迁移。当前快照、提交和逐文件校验见 [vendor/README.md](vendor/README.md) 与 [vendor/upstreams.lock.json](vendor/upstreams.lock.json)。全部 1007 个 Git 跟踪文件保留；适配只在 src/channel/upstream 中。

- muxicangxin/dsh-douyin @ 356427f6d475f30af5590ec636fb137e30fe6ecb：完整桥、runtime、队列、watcher 和工具实现。package.json 声明 MIT，该快照无独立 LICENSE 文件，未自行补造许可。
- LockyBee/dsh-douyin-agent @ 9c49833078f4b4d18b9211ef86d024e7f2e15739：完整仓库及其 LICENSE、媒体/分镜子依赖的来源和第三方声明。
- WangJiu-czy/dsh-bot-v2 @ 3dbe5496aa54c6cb515d5b588d5451b6a4af0510：完整工作区；各子目录原许可分别保留，dsh-aurabot/LICENSE 是 MIT，不能用根目录是否有 LICENSE 代替子项目核对。

本项目自身的 MIT 声明不替换上游及其子依赖的原始声明。下方是迁移前历史记录，“仅作行为规格”不再描述当前接入方式，douyin-im 也未作为运行依赖启用。

---

# 第三方声明

本项目采用 MIT。下列项目被**阅读、参考或（部分）复用**，按仓库与 commit 记录。
原则见 [`docs/compatibility.md`](docs/compatibility.md) §4：**无 License 的仓库只作行为规格，不复制代码。**

## 依赖

| 项目 | 版本 | License | 用途 |
|---|---|---|---|
| DeepSeek Harness | 0.2.3-alpha.4 | MIT | 宿主框架（插件契约、Session、工具、preset、slots） |
| `douyin-im` | 1.1.0 | MIT | **可选**协议通道（默认不安装、不启用） |

> 当前代码不 import 任何第三方运行时包；Node 内置 `node:sqlite` 与 `node:crypto` 即可运行。
> 开发依赖：`typescript`、`@types/node`。

## 参考实现（含复用）

| 仓库 | commit | License | 复用方式 |
|---|---|---|---|
| `LockyBee/dsh-douyin-agent` | `9c49833` | MIT | 计划在 P3 复用抽帧/分镜合图/「无画面不回答」不变量；届时补记具体文件 |
| `aureth-labs/dsh-aurabot-qq` | `18a2f68` | MIT | 参考插件契约、preset 分档、模块 API 设计；人格文本作一次性导入源 |
| `CipherNoct/douyin-cli` | `f9b7366` | MIT | 参考 `reply-strategy.md` / 去重与审计策略；**不集成**其外部 Bridge 服务 |
| `Kanzhenijuede/*` | `f975784` / `022887d` | MIT | 参考「Aurabot 模块接抖音」的最小形态 |

## 仅作行为规格（未复制代码）

| 仓库 | commit | 说明 |
|---|---|---|
| `muxicangxin/dsh-douyin` | `356427f` | 仓库无 LICENSE 文件（`package.json` 声明 MIT 但无授权文本）。仅参考其**公开可观察的协议事实**：页内接口路径、错误码语义（如 `E_STALE` / `E_LOGIN_REQUIRED`）、通知类型枚举 |
| `WangJiu-czy/dsh-bot-v2` | `3dbe549` | 无 License。仅参考其架构形态（IM adapter registry、游标账本、回执分类）；实现为本项目独立编写 |

若维护者后续补充 License，可重新评估复用范围。
