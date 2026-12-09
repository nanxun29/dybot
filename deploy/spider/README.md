# 可选 `DouYin_Spider` Python Sidecar（`DYBO_BROWSER_BACKEND=spider`）

本目录提供与 `dybot` 默认 Chrome CDP 通道并列的可选协议后端，用于低资源对照实测（约 200 MB 内存）。

## 启用方式

1. 在 `deploy/.env` 中配置双账号凭证（务必包含浏览器登录后拿到的 `UIFID` 字段）：
   ```env
   DYBO_BROWSER_BACKEND=spider
   DOUYIN_SPIDER_ENDPOINT=http://douyin-spider:9300
   OWNER_DY_COOKIES=...
   AVATAR_DY_COOKIES=...
   AVATAR_DY_TICKET=...
   AVATAR_DY_CLIENT_CERT=...
   AVATAR_DY_PRIVATE_KEY=...
   ```
2. 启动 sidecar 与应用容器：
   ```bash
   docker compose -f deploy/docker-compose.yml --profile spider --profile app up -d --build
   ```
3. 如需随时切回默认浏览器 CDP 架构，删除/注释 `DYBO_BROWSER_BACKEND=spider` 并重启 `app` 即可。

## 注意事项
- `owner` 角色在 sidecar 与 `SpiderChannel` 两层均强制只读（任何写请求返回 `403 E_OWNER_READONLY`）；
- 群聊（`conversation_type=2`）与实时私信 WS 需配合有效 `DY_TICKET` / 证书使用，触发滑块或 Cookie 失效时需回浏览器重新登录后更新 `.env`。
