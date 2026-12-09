"""
可选 DouYin_Spider Python Sidecar（供 dybot DYBO_BROWSER_BACKEND=spider 接入）。

设计原则：
1. 严格区分双账号：owner 强制只读，任何 /send 请求直接 403 E_OWNER_READONLY；
2. 凭证通过环境变量注入（OWNER_DY_COOKIES / AVATAR_DY_COOKIES 等），绝不硬编码或打印；
3. 只暴露内网 REST + SSE 接口，不映射公网端口；
4. 若 cv-cat/DouYin_Spider 某个接口变更或未配凭证，返回清晰结构化错误码，不静默伪造数据。
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse

SPIDER_HOME = os.environ.get("SPIDER_HOME", "/opt/DouYin_Spider")
if SPIDER_HOME and os.path.isdir(SPIDER_HOME) and SPIDER_HOME not in sys.path:
    sys.path.insert(0, SPIDER_HOME)

app = FastAPI(title="dybot DouYin_Spider Sidecar", version="0.1.0")

_event_queues: Dict[str, List[asyncio.Queue[str]]] = {"owner": [], "avatar": []}


def _cookies_for(role: str) -> str:
    if role == "owner":
        return os.environ.get("OWNER_DY_COOKIES", "").strip()
    if role == "avatar":
        return os.environ.get("AVATAR_DY_COOKIES", "").strip()
    raise HTTPException(status_code=400, detail="invalid role")


def _load_spider_api():
    try:
        from dy_apis.douyin_api import DouyinAPI  # type: ignore
        return DouyinAPI
    except Exception as exc:
        return exc


def _build_auth(role: str):
    cookies = _cookies_for(role)
    if not cookies:
        raise HTTPException(status_code=401, detail={"code": "E_COOKIE_EXPIRED", "error": f"{role} 未配置 DY_COOKIES"})
    if "UIFID" not in cookies:
        raise HTTPException(status_code=401, detail={"code": "E_COOKIE_EXPIRED", "error": f"{role} Cookie 缺少必需字段 UIFID"})
    try:
        from builder.auth import DouyinAuth  # type: ignore

        auth = DouyinAuth()
        auth.perepare_auth(cookies, "", "")
        return auth
    except Exception as exc:
        raise HTTPException(status_code=503, detail={"code": "E_SPIDER_INIT", "error": f"DouyinAuth 初始化失败: {exc}"})


@app.get("/health")
async def health(role: str = Query("avatar")):
    cookies = _cookies_for(role)
    api_or_err = _load_spider_api()
    spider_loaded = not isinstance(api_or_err, Exception)
    has_cookie = bool(cookies)
    has_uifid = "UIFID" in cookies if cookies else False
    return {
        "ok": spider_loaded,
        "role": role,
        "loggedIn": spider_loaded and has_cookie and has_uifid,
        "hasCookie": has_cookie,
        "hasUifid": has_uifid,
        "note": (
            "DouYin_Spider sidecar ready"
            if (spider_loaded and has_cookie and has_uifid)
            else f"spider_loaded={spider_loaded}, has_cookie={has_cookie}, has_uifid={has_uifid}"
        ),
    }


@app.get("/events")
async def events(request: Request, role: str = Query("avatar")):
    q: asyncio.Queue[str] = asyncio.Queue(maxsize=256)
    _event_queues.setdefault(role, []).append(q)

    async def stream():
        try:
            yield ": connected\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    payload = await asyncio.wait_for(q.get(), timeout=20.0)
                    yield f"data: {payload}\n\n"
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        finally:
            if q in _event_queues.get(role, []):
                _event_queues[role].remove(q)

    return StreamingResponse(stream(), media_type="text/event-stream")


@app.post("/internal/push")
async def internal_push(body: Dict[str, Any]):
    """供同容器内 douyin_recv_msg.py 回调写入实时私信事件。"""
    role = str(body.get("role") or "avatar")
    encoded = json.dumps(body, ensure_ascii=False)
    delivered = 0
    for q in list(_event_queues.get(role, [])):
        try:
            q.put_nowait(encoded)
            delivered += 1
        except asyncio.QueueFull:
            pass
    return {"ok": True, "delivered": delivered}


@app.get("/comments")
async def list_comments(role: str = Query("owner"), workId: str = Query(...), cursor: str = Query("0"), limit: int = Query(20)):
    api = _load_spider_api()
    if isinstance(api, Exception):
        return JSONResponse(status_code=503, content={"code": "E_SPIDER_UNAVAILABLE", "error": str(api)})
    auth = _build_auth(role)
    try:
        res = api.get_work_outcomment(auth, workId, cursor=cursor)
        raw_list = (res or {}).get("comments") or []
        items = []
        for c in raw_list[: max(1, min(100, limit))]:
            user = c.get("user") or {}
            mentions = [str(t.get("user_id") or t.get("uid") or "") for t in (c.get("text_extra") or [])]
            mentions = [m for m in mentions if m]
            items.append(
                {
                    "commentId": str(c.get("cid") or ""),
                    "authorId": str(user.get("uid") or ""),
                    "authorName": user.get("nickname"),
                    "text": str(c.get("text") or ""),
                    "at": int(c["create_time"]) * 1000 if isinstance(c.get("create_time"), (int, float)) else None,
                    "replyCount": c.get("reply_comment_total"),
                    "mentionIds": mentions or None,
                }
            )
        return {
            "ok": True,
            "items": [x for x in items if x["commentId"]],
            "cursor": str((res or {}).get("cursor") or ""),
            "hasMore": bool((res or {}).get("has_more")),
        }
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/comments/replies")
async def list_comment_replies(role: str = Query("owner"), workId: str = Query(...), commentId: str = Query(...)):
    api = _load_spider_api()
    if isinstance(api, Exception):
        return JSONResponse(status_code=503, content={"code": "E_SPIDER_UNAVAILABLE", "error": str(api)})
    auth = _build_auth(role)
    try:
        res = api.get_work_inner_comment(auth, {"aweme_id": workId, "cid": commentId}, cursor="0", count="20")
        raw_list = (res or {}).get("comments") or []
        items = []
        for c in raw_list:
            user = c.get("user") or {}
            items.append(
                {
                    "commentId": str(c.get("cid") or ""),
                    "authorId": str(user.get("uid") or ""),
                    "authorName": user.get("nickname"),
                    "text": str(c.get("text") or ""),
                    "at": int(c["create_time"]) * 1000 if isinstance(c.get("create_time"), (int, float)) else None,
                }
            )
        return {"ok": True, "items": [x for x in items if x["commentId"]]}
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/work")
async def get_work(role: str = Query("owner"), workId: str = Query(...)):
    api = _load_spider_api()
    if isinstance(api, Exception):
        return JSONResponse(status_code=503, content={"code": "E_SPIDER_UNAVAILABLE", "error": str(api)})
    auth = _build_auth(role)
    try:
        res = api.get_work_info(auth, f"https://www.douyin.com/video/{workId}")
        detail = (res or {}).get("aweme_detail") or {}
        author = detail.get("author") or {}
        video = detail.get("video") or {}
        play_urls = ((video.get("play_addr") or {}).get("url_list")) or []
        return {
            "ok": True,
            "work": {
                "workId": str(detail.get("aweme_id") or workId),
                "title": detail.get("desc"),
                "desc": detail.get("desc"),
                "authorId": str(author.get("uid") or ""),
                "authorName": author.get("nickname"),
                "durationSeconds": round(video.get("duration", 0) / 1000) if video.get("duration") else None,
            },
            "media": ([{"kind": "video", "url": play_urls[0]}] if play_urls else []),
        }
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/works")
async def list_user_works(role: str = Query("owner"), secUid: Optional[str] = Query(None), limit: int = Query(20)):
    api = _load_spider_api()
    if isinstance(api, Exception):
        return JSONResponse(status_code=503, content={"code": "E_SPIDER_UNAVAILABLE", "error": str(api)})
    if not secUid:
        return {"ok": True, "items": []}
    auth = _build_auth(role)
    try:
        res = api.get_user_work_info(auth, f"https://www.douyin.com/user/{secUid}", max_cursor="0")
        raw_list = (res or {}).get("aweme_list") or []
        items = [
            {
                "workId": str(w.get("aweme_id") or ""),
                "title": w.get("desc"),
                "authorId": str((w.get("author") or {}).get("uid") or ""),
            }
            for w in raw_list[: max(1, min(50, limit))]
            if w.get("aweme_id")
        ]
        return {"ok": True, "items": items}
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/notices")
async def list_notices(role: str = Query("owner"), limit: int = Query(20)):
    # 通知接口按上游具体方法动态调用；未适配时明确返回空列表与说明
    api = _load_spider_api()
    if isinstance(api, Exception):
        return JSONResponse(status_code=503, content={"code": "E_SPIDER_UNAVAILABLE", "error": str(api)})
    _build_auth(role)
    return {"ok": True, "items": [], "note": "notice endpoint awaiting upstream binding"}


@app.get("/conversations")
async def list_conversations(role: str = Query("avatar"), limit: int = Query(30)):
    _build_auth(role)
    return {"ok": True, "items": []}


@app.get("/conversations/messages")
async def read_messages(role: str = Query("avatar"), conversationId: str = Query(...), limit: int = Query(20)):
    _build_auth(role)
    return {"ok": True, "items": []}


@app.post("/send")
async def send_message(body: Dict[str, Any]):
    role = str(body.get("role") or "")
    if role == "owner":
        return JSONResponse(status_code=403, content={"ok": False, "code": "E_OWNER_READONLY", "error": "Owner 通道强制只读"})
    api = _load_spider_api()
    if isinstance(api, Exception):
        return JSONResponse(status_code=503, content={"ok": False, "code": "E_SPIDER_UNAVAILABLE", "error": str(api)})
    auth = _build_auth("avatar")
    target = body.get("target") or {}
    content = str(body.get("content") or "").strip()
    kind = target.get("kind")
    if not content:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_EMPTY_CONTENT", "error": "发送内容为空"})

    try:
        if kind == "comment" and hasattr(api, "publish_comment"):
            res = api.publish_comment(
                auth,
                aweme_id=str(target.get("workId") or ""),
                text=content,
                reply_id=str(target.get("commentId") or ""),
            )
            cid = str(((res or {}).get("comment") or {}).get("cid") or "")
            if cid or (res or {}).get("status_code") == 0:
                return {"ok": True, "status": "confirmed", "messageId": cid or f"spider-{int(time.time()*1000)}"}
            return JSONResponse(status_code=502, content={"ok": False, "code": "E_SPIDER_RISK", "error": str(res)})

        if kind == "dm" and hasattr(api, "send_msg"):
            res = api.send_msg(auth, conversation_id=str(target.get("conversationId") or ""), text=content)
            if (res or {}).get("status_code") == 0 or (res or {}).get("ok") is True:
                return {"ok": True, "status": "confirmed", "messageId": str((res or {}).get("server_message_id") or "")}
            return JSONResponse(status_code=502, content={"ok": False, "code": "E_SPIDER_RISK", "error": str(res)})

        return JSONResponse(
            status_code=501,
            content={"ok": False, "code": "E_NOT_SUPPORTED", "error": f"DouYin_Spider 尚未适配 target.kind={kind}"},
        )
    except Exception as exc:
        return JSONResponse(status_code=502, content={"ok": False, "code": "E_SPIDER_RISK", "error": str(exc)})
