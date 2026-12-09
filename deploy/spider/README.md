# DouYin_Spider 可选协议 Sidecar

本目录提供可选的 `cv-cat/DouYin_Spider`（默认锁定已验证提交 `d151f9c2980abc304c1ae4918c2272675cd9e4c2`）Python 协议侧车，与默认浏览器方案（Chrome CDP + Web 内存 Store + Network Tap）解耦共存。

## 1. 推荐登录方式：DSH 管理面板内直接扫码（免手动导 Cookie）

1. 启动 sidecar 与应用宿主：
   ```bash
   docker compose -f deploy/docker-compose.yml --profile spider --profile app up -d
   ```
2. 打开 DSH 管理面板 → **抖音分身** → **系统与能力** → **「轻量协议后端（DouYin_Spider）与扫码登录」** 卡片：
   - 点击 **「大号扫码登录」**（仅只读监控，服务端强制拒绝任何写操作）
   - 点击 **「小号扫码登录」**（登录后自动建立 `DouyinRecvMsg` 实时 WebSocket 推送）
3. 扫码确认后，完整会话凭证（Cookie、`ticket`、`ts_sign`、`client_cert`、`private_key`、`dtrait_blob`）会自动持久化到 Docker 命名卷 `spider-data`（`/data/spider/{owner,avatar}.json`，权限 `0600`），容器重启无需重复扫码。
4. 确认双账号登录完成后，若希望将运行时通道切换为轻量协议后端，在 `deploy/.env` 中设置：
   ```env
   DYBO_BROWSER_BACKEND=spider
   DOUYIN_SPIDER_ENDPOINT=http://douyin-spider:9300
   ```
   然后重启 `app` 容器即可。如需切回默认浏览器后端，将 `DYBO_BROWSER_BACKEND` 改回 `upstream`（或删除该行）即可一键回滚。

## 2. 备选方式：通过环境变量注入凭证

如不方便扫码，也可在 `deploy/.env` 中手动提供（持久化文件优先级高于环境变量）：
- `OWNER_DY_COOKIES`（可选配套 `OWNER_DY_TICKET`、`OWNER_DY_TS_SIGN`、`OWNER_DY_CLIENT_CERT`、`OWNER_DY_PRIVATE_KEY`、`OWNER_DY_DTRAIT_BLOB`）
- `AVATAR_DY_COOKIES`（及同会话配套 `AVATAR_DY_*` 字段，评论发布需完整同会话 `ticket/ts_sign/dtrait_blob`）

## 3. 安全红线与边界说明

- **Owner 绝对只读**：`POST /send` 与 `SpiderChannel.send` 双重拦截 `role=owner`（直接返回 `403 E_OWNER_READONLY`）。
- **无公网暴露**：sidecar 仅监听 `internal` Docker 网络 `9300` 端口，扫码与状态接口均通过 DSH 鉴权路由 `/api/douyin/spider/*` 代理。
- **风控提醒**：协议后端不经过真实浏览器渲染，遇到滑块/二次验证（`E_CHALLENGE_REQUIRED`）或凭证过期（`E_COOKIE_EXPIRED`）会立刻停止发送并在面板报错，可随时切回默认浏览器后端（`DYBO_BROWSER_BACKEND=upstream`）。
