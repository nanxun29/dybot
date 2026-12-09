# Linux 部署（headless / xvfb / remote-cdp）

> **状态：应用镜像已成功构建，默认启动、控制台、管理令牌与 Docker 健康检查已通过。** 双浏览器登录和长期运行仍待验收；最新实测见 [`../docs/readiness.md`](../docs/readiness.md)。
> 未验证就不算完成——请按 §5 的检查单逐条确认后，把结果写进 [`../docs/probes.md`](../docs/probes.md)。

## 1. 三种模式怎么选

| 模式 | 何时用 | 怎么起 |
|---|---|---|
| `remote-cdp` | **生产推荐**：浏览器跑在 sidecar 容器，插件进程只连 CDP | `docker compose up -d`（本目录） |
| `xvfb` | 首次登录、过验证码、需要人眼看页面 | 容器内默认就是这个形态（Xvfb + noVNC） |
| `headless` | 已完成登录、追求低内存 | 不用本目录 compose，直接 `planLaunch()` 生成参数起 Chromium |

`deployMode` 在配置 `channel.browser.deployMode` 里切换，不是编译期开关。

## 2. 一账号一容器

```
browser-owner   (Profile: profile-owner)   CDP 9222 仅容器网络   noVNC → 127.0.0.1:6080
browser-avatar  (Profile: profile-avatar)  CDP 9222 仅容器网络   noVNC → 127.0.0.1:6081
app             (DSH 宿主，profile: app)   连上面两个 CDP
```

两个账号各自独立重启、独立 Profile、独立登录态。**任一账号失效不牵连另一个**——这是 D2 的硬要求，别为了省内存把两个账号塞进一个 Chromium。

## 3. 起服务

```bash
cd deploy
docker compose up -d --build        # 只起两个浏览器
# 将 .env.example 复制为 .env，在本地填入 DSH_PACKAGE、provider/model 和管理令牌。
docker compose --env-file .env --profile app build app
docker compose --env-file .env --profile app up -d
# 只验证配置：docker compose --profile app config --quiet
```

## 4. 人工登录（首次必做）

CDP 与 noVNC **都不暴露公网**，所以要用 SSH 隧道：

```bash
ssh -L 6080:127.0.0.1:6080 -L 6081:127.0.0.1:6081 <your-host>
# 本地浏览器打开：
#   http://127.0.0.1:6080/vnc.html   → Owner 账号
#   http://127.0.0.1:6081/vnc.html   → Avatar 账号
```

在 noVNC 里打开 `https://www.douyin.com/` 扫码登录。登录态落在 `profile-owner` / `profile-avatar` 卷里，容器重启不掉。

> 无头模式（`headless`）**无法扫码**。要长跑又省内存，做法是：先用 xvfb 模式登录一次 → 保留 Profile → 切 `headless` 复用同一 Profile 目录。

## 5. 检查单（验证完请回填 probes.md）

- [ ] `docker compose config` 无报错
- [ ] 两个容器 `healthy`（`HEALTHCHECK` 查的是容器内 `/json/version`）
- [ ] 容器内 `curl 127.0.0.1:9222/json/version` 返回 Chrome 版本
- [ ] **宿主机** `curl 127.0.0.1:6080` 能开 noVNC；`curl <host>:9222` **不通**（证明 CDP 未暴露）
- [ ] 两个账号同时在线 30 分钟不掉
- [ ] 重启 `browser-avatar` 后 Avatar 仍在线，且 Owner 不受影响
- [ ] 内存占用记录（两实例 Chromium 在 2G 机器上是否够）
- [ ] `ffmpeg -version` 在 app 容器内可用（P3 需要）

## 6. 安全边界

- CDP 端口不映射宿主；容器内由 `socat` 从 `0.0.0.0:9222` 转到 `127.0.0.1:9223`，Chromium 本身只监听回环。
- noVNC `-localhost` + 宿主只绑 `127.0.0.1`。
- `no-new-privileges`，不挂 docker socket，不用 `--privileged`。
- 不做设备指纹伪造、不绕过验证码；遇到验证码就停下等人。

## 7. 原生宿主配置

镜像按 `DSH_PACKAGE` 明确固定发行版本；本轮 keyless 服务验证使用 `@deepseek-ai/dsh@0.2.3-alpha.4` 对应服务包。全量 CLI 应用容器启动已通过无账号 smoke；双浏览器/真实模型仍待验收。
`DYBO_AGENT_PROVIDER` 必须是 DSH 已注册的 provider，`DYBO_AGENT_MODEL` 必须是该 provider 的模型 ID。缺少任一项时 Agent 能力不可用，排队任务不会假装执行。
`DYBO_VISION_MODEL` 当前不是配置加载器读取的环境变量；请在控制台设置 `media.visionModel`。不要使用未经 provider 确认支持图像的占位模型名。

DSH 不允许通配地址。`start-app.sh` 默认监听容器的具体 IPv4 地址，端口为 `${DYBO_PORT:-8080}`；可用 `DYBO_BIND_HOST` 指定具体地址。Compose 默认只将宿主的 `127.0.0.1:8080` 映射过去。若改端口，应同时改 Compose 映射。
`/console` 健康检查只证明插件路由已挂载，双账号状态要查 `/api/douyin/capabilities`（带 `x-dybo-token`）。dybot API 使用自己的管理令牌，独立于 DSH Peer 登录。
源码接入本机 DSH 时，将 patch 的插件 `name` 改为 checkout 下 `src/index.ts` 的绝对 `file:///` URL；容器已有专用 `cordis.app.patch.yml`，不依赖全局解析 dybot 包名。
