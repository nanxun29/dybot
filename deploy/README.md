# Linux 部署（headless / xvfb / remote-cdp）

> **状态：文件已就绪，尚未在目标 Linux 机上构建验证**（本机 Docker daemon 未运行、WSL 被策略禁止）。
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
docker compose --profile app up -d  # 连插件宿主一起起（需先按 DSH 官方方式装好）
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
