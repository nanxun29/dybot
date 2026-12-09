# 完整上游快照

用户于 2026-12-09 要求抖音底层尽量完整迁移，避免只摘取部分实现。
本目录保存三个仓库的全部 Git 跟踪文件，共 1007 个文件；未删减源码、测试、文档、部署脚本或关联模块。

| 上游 | 固定提交 | 文件数 | 接入方式 |
|---|---|---:|---|
| muxicangxin/dsh-douyin | 356427f6d475f30af5590ec636fb137e30fe6ecb | 39 | 默认浏览器桥和完整服务 runtime，28 条桥命令、31 个原始服务方法 |
| LockyBee/dsh-douyin-agent | 9c49833078f4b4d18b9211ef86d024e7f2e15739 | 380 | 完整浏览器、聊天、评论、媒体与分镜库；保留其所有依赖路径和测试 |
| WangJiu-czy/dsh-bot-v2 | 3dbe5496aa54c6cb515d5b588d5451b6a4af0510 | 588 | 完整工作区快照，包括抖音模块及关联代码；不额外启动 QQ 运行时 |

`upstreams.lock.json` 记录每个文件的原始 Git blob、mode 与 SHA-256。
运行 `npm run verify:upstreams` 检查完整性。使用 `scripts/vendor-upstreams.py --cache <本地上游克隆父目录>` 可从固定提交重新物化原始 Git blob。

所有适配代码在 `src/channel/upstream/`，不得直接修改快照文件来让测试通过。
Docker 的浏览器连接、数据目录、双账号职责由薄适配提供，原桥命令处理器、服务、队列和 watcher 均直接装配。
原服务读完私信会恢复页面；适配仅为保留平台原始 ID 和既有游标再定位，且持续核验真实目标。

## 测试

- `npm run test:upstream`：完整 dsh-douyin 原测试；Windows 自动使用现有 Docker 本地镜像，Linux 使用 Node 24。
- `node scripts/test-upstreams.mjs --project=dsh-douyin-agent`：完整第二套上游测试，包含需要专用 Edge 的真实浏览器合成用例。
- `node scripts/test-upstreams.mjs --project=dsh-bot-v2`：第三套上游的全部抖音模块测试，包含其私有 SDK 依赖契约。

本项目默认运行 CDP，不建立私有协议连接；原 SDK 源码仍完整保存。Edge 与 SDK 缺失的测试不得被报告为通过，也不得删除这些用例。

## 原始声明

各仓库及子目录的许可、第三方声明与来源文件均原样保留。本项目自身的 MIT 声明不替换这些原始声明。
`dsh-douyin` 的 package.json 声明 MIT，但该快照没有独立 LICENSE 文件；`dsh-bot-v2/dsh-aurabot/LICENSE` 是 MIT。
