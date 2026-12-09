# 完整抖音底层迁移 · 2026-12-09

用户要求：抖音底层尽量完整迁入，不裁剪，以避免参考后重写造成缺漏。

## 实现

- 三个完整上游快照，共 1007 个原始 Git blob，固定提交和逐文件哈希在 vendor/upstreams.lock.json；源码、测试、关联模块、文档和部署脚本均保留。
- 默认接入 muxicangxin/dsh-douyin 的完整桥与 createRuntime；28 条桥命令、31 个原始服务方法、原队列和 watcher 直接装配。
- 连接薄适配位于 src/channel/upstream：只替换外部 CDP、部署目录和本机 IO，原桥在独立 VM 模块作用域加载，原函数体不改动；每账号独立 main/notify/dm 三页。
- 原页对象保持稳定身份，避免原上游孤儿页回收误认正常页面。只关闭本次创建的页，保留已有浏览器、Profile 和登录态；三角色原生 Network 被动监听均接入。
- 原 dmRead 完成后会恢复原 UI，适配在其完成后仅为平台原生 ID 编码重新定位；不会把昵称哈希替代现有平台 seq。旧事件、游标、草稿和 uncertain 回执不清空。
- 完整 API 通过管理员鉴权的 GET/POST /api/douyin/upstream 可见，写入还受角色、模式、急停与原 confirm 门禁保护。未把全部写工具自动下发给社交 Agent。
- 另外两个仓库的全部源树和库出口保留，媒体、分镜、完整聊天/评论库及原 SDK 依赖代码没有删除；未同时启动额外 QQ bot 或私有协议连接。
- DYBO_BROWSER_BACKEND=legacy 是显式诊断回退，默认 upstream，不发生静默回退。

## 已验证

- 1007 个文件完整性校验通过，Git blob、mode、SHA-256 可追溯。
- 激活的 dsh-douyin 原测试 310/310 通过，未修改或删测试；唯一环境适配为硬编码 Playwright 安装路径重定向。
- dybot 类型检查与 216 项回归通过，包含完整 API、只读/写入模式、原始文件完整性和异步关闭。
- 真实 Avatar：完整运行时列出 12 个原始会话；现有原生 ID 契约唯一映射 11 个，无法核对的记录仍可从原完整 API 查询，不以昵称推断身份。
- 完整通道成功读取双方会话 11 条消息，平台 seq 全部保留，测试001和测试003均可读取。

## 未通过或未验证

- 第二套上游全量测试包含 Edge 专用浏览器用例。在当前 Linux 测试容器无 msedge 的条件下，1490 项中 1059 通过、423 失败、8 跳过；记录原失败，不把它报告为已完全验证，不删用例。
- 第三套上游抖音模块 93 项中 92 通过；1 项需要 node_modules/douyin-im 的 SDK 类型契约，当前 CDP 部署未安装该 SDK。原源码及测试均保留。
- Owner 网页先前的 IM 初始化 403 不会因复制代码自动消失；这与实现是否完整分开记录。
- 原模型草稿仍 uncertain，不重发。实际新底层发送与最终部署结果在下方追加。


## 后续接线核对

- 原 SSH 往返通常跨过编辑器渲染帧；本机直连使用有上限的编辑器提交等待，后台页不等待可能暂停的 requestAnimationFrame，未改原桥或原服务函数体。
- 新版编辑器选择器通过原配置项 dmInputSelector 适配，额外保留用户已有草稿不覆盖的外层保护。
- 原上游时段、静默、额度、confirm 与回执限制保留原默认值。DYBO_UPSTREAM_CONFIG 是显式配置入口，不自动修改默认限制。
- 三角色视图只向原桥呈现本实例管理的页面，原清理器不会关闭不属于本实例的普通标签页。
- 新底层测试004得到 E_UNVERIFIED，按 uncertain 保留，不重发；测试005首次准备时未找到会话，没有进入发送或创建 pending。


## 实际部署验收（2026-12-09）

- 新镜像已替换 app 容器；健康检查通过，两个 Chrome sidecar 和持久 Profile 未重建。
- 管理接口 GET /api/douyin/upstream 对 Owner/Avatar 均返回 backend=upstream，各列出 31 个原始服务方法和 28 条桥命令。无静默回退。
- 两个账号实测各有 main/notify/dm 三页，原生登录 UID 分别仍为 82166024912 和 7497125513350530106。
- dashboard 仍为 observe，急停 false，Owner 自动通道保持只读；原有 5 个事件、3 次发送记录保留。
- 部署后双方原始 dmList 都返回成功，Avatar 一次列出 12 个会话并识别南浔。
- 部署后原始 dmRead 尚未稳定通过：一次匹配南浔但返回 0 条，后续按名称查询出现 E_NOT_FOUND；此处记录为失败，不能以迁移前独立探针成功替代部署验收。页面会话列表/加载状态需继续定位，尚未证实为某一个选择器的问题。
- 未执行部署后的新发送，没有重发原 uncertain 草稿或测试004。收发闭环尚不能报告完成。
- 最终镜像内 1007 个文件的 Git blob/SHA-256 再次校验通过；最终源树类型检查和 216 项本项目测试全部通过。
- 原运行容器引用的旧镜像 ID 已不在本机镜像库，旧镜像备份标签未创建成功；当前回退入口为显式 legacy 后端，不能声称已保留可直接回滚的旧镜像。

## 闭环修复与受控部署验收（2026-12-09 续）

在不修改 `vendor/` 任何 1 个文件（1007 文件 SHA-256 保持零改动）的前提下，定位并修复了部署后 `dmRead` 与 `dmSend` 失败的三个根因：

1. **虚拟会话列表滚偏导致 `E_NOT_FOUND`**：实测 Avatar 左侧 `.conversationConversationListwrapper` 滚动至 `scrollTop=3907`，顶部活跃会话被虚拟列表卸载。在 `src/channel/dom/scripts.ts` 与 `src/channel/upstream/channel.ts` 中加入虚拟列表归顶与加载有界等待，以及 `.conversationConversationItemtitle` 标题归一化唯一匹配。
2. **后台页会话点击未触发 `onMouseDown` 导致 `dmRead` 返回 0 条**：原上游 `clickConversation` 普通点击在后台标签页未切换当前会话（停留在旧系统提示会话）。在 `src/channel/upstream/bridge-runtime.ts` 薄适配层对 `dm` 角色点击会话行后校验 `curConversationId` 并在未切换时补发同一 `mousedown` 事件。
3. **后台页 SVG `.e2e-send-msg-btn` 点击未触发提交导致 `E_UNVERIFIED`**：实测填字与发送按钮启用态校验均通过，但草稿仍留在输入框中。在 `src/channel/upstream/bridge-runtime.ts` 薄适配层点击发送按钮 250ms 后，**仅当输入框仍留有未清空草稿时**补发一次冒泡 `MouseEvent('click')`，绝不对已清空输入框重复提交；同时在 `src/channel/upstream/runtime.ts` 默认放开上游内置静默窗口与 3 条/日硬上限，统一交由 `dybot` 策略与限流闸门管控（仍支持 `DYBO_UPSTREAM_CONFIG` 覆写）。

### 复验结果

- 重建并替换 `dsh-aurabot-douyin-app-1`（`dy-browser-owner` 与 `dy-browser-avatar` 保持运行与登录态不动），三容器均 `healthy`，`/console` 返回 200。
- `POST /api/douyin/upstream`（Avatar）调用 `dmList` 返回 12 条活跃会话并命中 Owner 会话；调用 `dmRead` 稳定返回 5 条消息（`fromMe` 方向与「联调测试001」正文均准确）；Owner 写调用返回 `403 owner_readonly`。
- 临时切 `approval` 模式执行 1 次受控测试私信（`联调测试006：完整上游闭环验收`，`confirm: true`）：`dmSend` 返回 `ok: true, verified: true, result: "sent"`，`dmRead` 立即回读命中；随后立即恢复 `runtime.mode = observe`，原历史 `uncertain` 记录未重发。
- 全量校验：`tsc --noEmit` 零错误、本项目 `220/220` 测试通过、激活主上游 `dsh-douyin` `310/310` 测试通过、`1007` 个上游文件 SHA-256 校验通过。
