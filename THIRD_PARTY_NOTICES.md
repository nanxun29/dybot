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
