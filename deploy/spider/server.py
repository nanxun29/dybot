"""
可选 DouYin_Spider Python Sidecar（供 dybot DYBO_BROWSER_BACKEND=spider 接入）。

直接复用上游 cv-cat/DouYin_Spider（固定提交 d151f9c2980abc304c1ae4918c2272675cd9e4c2）能力：
1. 双账号独立凭证与持久化：支持在 DSH 面板内直接扫码登录大号（owner）与小号（avatar），
   完整凭证（Cookie + ticket + ts_sign + client_cert + private_key + dtrait_blob）落盘到
   SPIDER_DATA_DIR/{role}.json（权限 0600），也兼容通过环境变量注入（OWNER_DY_COOKIES 等）；
2. 严格区分双账号：owner 强制只读，任何 /send 请求直接 403 E_OWNER_READONLY；
3. 实时消息推送：小号登录后自动启动上游 DouyinRecvMsg 长连接线程，将私信/群聊 protobuf
   消息写入内存会话缓存并实时推送到 SSE /events；
4. 全部 REST 接口对齐上游真实签名（get_work_out_comment / get_work_inner_comment /
   get_notice_list / get_work_info / get_user_work_info / publish_comment /
   create_conversation / send_msg），绝不打印或回传敏感凭证原文。
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import os
import re
import sys
import threading
import time
import uuid
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Deque, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse

_log = logging.getLogger("uvicorn.error")

SPIDER_HOME = os.environ.get("SPIDER_HOME", "/opt/DouYin_Spider")
if SPIDER_HOME and os.path.isdir(SPIDER_HOME) and SPIDER_HOME not in sys.path:
    sys.path.insert(0, SPIDER_HOME)

SPIDER_DATA_DIR = os.environ.get("SPIDER_DATA_DIR", "/data/spider")
VALID_ROLES = ("owner", "avatar")

_event_queues: Dict[str, List[asyncio.Queue[str]]] = {"owner": [], "avatar": []}
_main_loop: Optional[asyncio.AbstractEventLoop] = None
_state_lock = threading.RLock()
_auth_cache: Dict[str, Any] = {}
_auth_meta: Dict[str, Dict[str, Any]] = {}


# ---------------------------------------------------------------------------
# 上游模块按需导入
# ---------------------------------------------------------------------------

def _load_spider_modules():
    try:
        # 必须先导入 dy_apis.douyin_api 再导入 builder.auth，避免上游两者的循环导入顺序报错
        import dy_apis.douyin_api as douyin_api_mod  # type: ignore
        from dy_apis.douyin_api import DouyinAPI  # type: ignore
        from builder.auth import DouyinAuth  # type: ignore
        from dy_apis.douyin_recv_msg import DouyinRecvMsg  # type: ignore
        from dy_apis.login_api import DYLoginApi  # type: ignore
        from static import Live_pb2, Response_pb2  # type: ignore
        from builder.params import Params as _SpiderParams  # type: ignore

        # 上游 DouYin_Spider 的 Params.__init__(self, params={}) 使用了可变默认 dict，
        # 并发或连续调用时会导致 insert_ids / aweme_id 等参数跨请求串味与签名错乱。
        # 运行期安全覆写为每次独立创建 dict（不改动 vendor/ 源码）。
        if not getattr(_SpiderParams, "_dybot_safe_init", False):
            def _safe_params_init(self, params=None):
                self.params = {} if params is None else dict(params)
            _SpiderParams.__init__ = _safe_params_init
            _SpiderParams._dybot_safe_init = True

        _install_verified_im_send(douyin_api_mod, DouyinAPI)

        return {
            "DouyinAuth": DouyinAuth,
            "DouyinAPI": DouyinAPI,
            "DYLoginApi": DYLoginApi,
            "DouyinRecvMsg": DouyinRecvMsg,
            "Live_pb2": Live_pb2,
            "Response_pb2": Response_pb2,
        }
    except Exception as exc:
        return exc


def _require_modules() -> Dict[str, Any]:
    mods = _load_spider_modules()
    if isinstance(mods, Exception):
        raise HTTPException(
            status_code=503,
            detail={"code": "E_SPIDER_UNAVAILABLE", "error": f"DouYin_Spider 模块不可用: {mods}"},
        )
    return mods


def _validate_role(role: str) -> str:
    r = (role or "").strip().lower()
    if r not in VALID_ROLES:
        raise HTTPException(status_code=400, detail={"code": "E_BAD_ROLE", "error": f"无效角色: {role}"})
    return r


# ---------------------------------------------------------------------------
# 持久化凭证管理（绝不向日志或 HTTP 响应输出明文 Cookie / 私钥 / ticket）
# ---------------------------------------------------------------------------

def _cred_path(role: str) -> str:
    return os.path.join(SPIDER_DATA_DIR, f"{role}.json")


def _read_saved_cred(role: str) -> Optional[Dict[str, Any]]:
    path = _cred_path(role)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and str(data.get("cookies") or "").strip():
            return data
    except Exception:
        return None
    return None


def _env_cred(role: str) -> Optional[Dict[str, Any]]:
    prefix = "OWNER_DY_" if role == "owner" else "AVATAR_DY_"
    cookies = os.environ.get(f"{prefix}COOKIES", "").strip()
    if not cookies:
        return None
    return {
        "cookies": cookies,
        "ticket": os.environ.get(f"{prefix}TICKET", "").strip() or None,
        "ts_sign": os.environ.get(f"{prefix}TS_SIGN", "").strip() or None,
        "client_cert": os.environ.get(f"{prefix}CLIENT_CERT", "").strip() or None,
        "private_key": os.environ.get(f"{prefix}PRIVATE_KEY", "").strip() or None,
        "dtrait_blob": os.environ.get(f"{prefix}DTRAIT_BLOB", "").strip() or None,
        "session_dtrait": os.environ.get(f"{prefix}SESSION_DTRAIT", "").strip() or None,
        "source": "env",
    }


def _extract_auth_record(auth: Any, source: str, uid: str = "", sec_uid: str = "") -> Dict[str, Any]:
    cookie_dict = getattr(auth, "cookie", None) or {}
    cookie_str = "; ".join(f"{k}={v}" for k, v in cookie_dict.items()) if isinstance(cookie_dict, dict) and cookie_dict else str(getattr(auth, "cookie_str", "") or "")
    return {
        "cookies": cookie_str,
        "ticket": getattr(auth, "ticket", None) or "",
        "ts_sign": getattr(auth, "ts_sign", None) or "",
        "client_cert": getattr(auth, "client_cert", None) or "",
        "private_key": getattr(auth, "private_key", None) or "",
        "aes_sign_safari": getattr(auth, "_dybot_aes_sign_safari", None) or "",
        "ecdh_key": getattr(auth, "_dybot_ecdh_key", None) or "",
        "xmst": getattr(auth, "_dybot_xmst", None) or "",
        "dtrait_blob": getattr(auth, "dtrait_blob", None) or "",
        "session_dtrait": getattr(auth, "session_dtrait", None) or "",
        "uid": uid or "",
        "sec_uid": sec_uid or "",
        "source": source,
        "updated_at": int(time.time() * 1000),
    }


def _save_cred(role: str, record: Dict[str, Any]) -> None:
    os.makedirs(SPIDER_DATA_DIR, exist_ok=True)
    path = _cred_path(role)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(record, fh, ensure_ascii=False, indent=2)
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)


def _delete_cred(role: str) -> None:
    path = _cred_path(role)
    try:
        if os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def _resolve_identity(mods: Dict[str, Any], auth: Any) -> Tuple[str, str]:
    api = mods["DouyinAPI"]
    uid = ""
    sec_uid = ""
    try:
        raw_uid = api.get_my_uid(auth)
        if raw_uid:
            uid = str(raw_uid)
    except Exception:
        pass
    try:
        raw_sec = api.get_my_sec_uid(auth)
        if raw_sec:
            sec_uid = str(raw_sec)
    except Exception:
        pass
    return uid, sec_uid


def _summarize_auth(role: str, auth: Any, meta: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    meta = meta or {}
    cookie_dict = getattr(auth, "cookie", None) or {}
    cookie_str = getattr(auth, "cookie_str", "") or ""
    has_cookie = bool(cookie_dict or cookie_str)
    has_uifid = bool((isinstance(cookie_dict, dict) and cookie_dict.get("UIFID")) or ("UIFID=" in cookie_str))
    has_session = bool((isinstance(cookie_dict, dict) and cookie_dict.get("sessionid")) or ("sessionid=" in cookie_str))
    has_ticket = bool(getattr(auth, "ticket", None) and getattr(auth, "ts_sign", None))
    has_dtrait = bool(getattr(auth, "dtrait_blob", None) or getattr(auth, "dtrait_profile", None))
    return {
        "role": role,
        "loggedIn": has_cookie and (has_uifid or has_session),
        "hasCookie": has_cookie,
        "hasUifid": has_uifid,
        "hasSession": has_session,
        "hasTicket": has_ticket,
        "hasDtrait": has_dtrait,
        "uid": meta.get("uid") or "",
        "secUid": meta.get("sec_uid") or "",
        "source": meta.get("source") or "",
        "updatedAt": meta.get("updated_at"),
    }


def _load_or_build_auth(role: str, *, allow_missing: bool = False) -> Optional[Any]:
    role = _validate_role(role)
    with _state_lock:
        if role in _auth_cache:
            return _auth_cache[role]

    mods = _load_spider_modules()
    if isinstance(mods, Exception):
        if allow_missing:
            return None
        raise HTTPException(status_code=503, detail={"code": "E_SPIDER_UNAVAILABLE", "error": str(mods)})

    record = _read_saved_cred(role) or _env_cred(role)
    if not record:
        if allow_missing:
            return None
        raise HTTPException(
            status_code=401,
            detail={"code": "E_COOKIE_EXPIRED", "error": f"{role} 尚未登录（请在 DSH 面板扫码登录或配置 {role.upper()}_DY_COOKIES）"},
        )

    DouyinAuth = mods["DouyinAuth"]
    try:
        auth = DouyinAuth.from_cookie(
            record["cookies"],
            ticket=record.get("ticket") or None,
            ts_sign=record.get("ts_sign") or None,
            client_cert=record.get("client_cert") or None,
            private_key=record.get("private_key") or None,
            dtrait_blob=record.get("dtrait_blob") or None,
            session_dtrait=record.get("session_dtrait") or None,
            bootstrap_creator=False,
        )
        _attach_extra_browser_sdk_fields(
            auth,
            aes_sign_safari=record.get("aes_sign_safari"),
            ecdh_key=record.get("ecdh_key"),
            xmst=record.get("xmst"),
        )
    except Exception as exc:
        if allow_missing:
            return None
        raise HTTPException(status_code=503, detail={"code": "E_SPIDER_INIT", "error": f"DouyinAuth 初始化失败: {exc}"})

    uid = str(record.get("uid") or "")
    sec_uid = str(record.get("sec_uid") or "")
    meta = {
        "uid": uid,
        "sec_uid": sec_uid,
        "source": record.get("source") or "file",
        "updated_at": record.get("updated_at"),
    }
    with _state_lock:
        _auth_cache[role] = auth
        _auth_meta[role] = meta
    return auth


# ---------------------------------------------------------------------------
# 实时私信/群聊缓存与上游 DouyinRecvMsg 长连接桥接（仅 avatar）
# ---------------------------------------------------------------------------

@dataclass
class _ConvState:
    conversation_id: str
    conversation_short_id: int = 0
    conversation_type: int = 1
    ticket: str = ""
    is_group: bool = False
    name: str = ""
    last_message_id: str = ""
    last_sender_id: str = ""
    updated_at: int = 0
    messages: Deque[Dict[str, Any]] = field(default_factory=lambda: deque(maxlen=60))


_conv_cache: Dict[str, _ConvState] = {}
_ws_receiver: Optional[Any] = None
_ws_thread: Optional[threading.Thread] = None
_ws_connected: bool = False
_ws_last_error: str = ""


def _broadcast_event(role: str, payload: Dict[str, Any]) -> None:
    encoded = json.dumps(payload, ensure_ascii=False)
    loop = _main_loop
    if loop is None or loop.is_closed():
        return

    def _enqueue() -> None:
        for q in list(_event_queues.get(role, [])):
            try:
                q.put_nowait(encoded)
            except asyncio.QueueFull:
                pass

    loop.call_soon_threadsafe(_enqueue)


def _pick_first_url(obj: Any) -> str:
    if isinstance(obj, str) and obj.startswith(("http://", "https://")):
        return obj
    if isinstance(obj, list):
        for item in obj:
            if isinstance(item, str) and item.startswith(("http://", "https://")):
                return item
        return ""
    if isinstance(obj, dict):
        for key in ("download_url_list", "origin_url_list", "large_url_list", "url_list", "medium_url_list", "thumb_url_list", "urls"):
            arr = obj.get(key)
            if isinstance(arr, list):
                for item in arr:
                    if isinstance(item, str) and item.startswith(("http://", "https://")):
                        return item
        uri = obj.get("uri")
        if isinstance(uri, str) and uri.startswith(("http://", "https://")):
            return uri
    return ""


def _read_pb_varint(buf: bytes, pos: int) -> Tuple[int, int]:
    result = 0
    shift = 0
    while pos < len(buf):
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift > 64:
            break
    raise ValueError("truncated varint")


def _parse_pb_fields(buf: bytes) -> List[Tuple[int, int, Any]]:
    """轻量级 Protobuf 线格式解码器：用于读取上游 Response_pb2.MessageBody 未定义的未知字段（如 ext map）。"""
    out: List[Tuple[int, int, Any]] = []
    pos = 0
    n = len(buf)
    while pos < n:
        try:
            tag, pos = _read_pb_varint(buf, pos)
        except Exception:
            break
        field_num = tag >> 3
        wire_type = tag & 0x07
        if wire_type == 0:
            try:
                val, pos = _read_pb_varint(buf, pos)
                out.append((field_num, wire_type, val))
            except Exception:
                break
        elif wire_type == 1:
            if pos + 8 > n:
                break
            out.append((field_num, wire_type, buf[pos : pos + 8]))
            pos += 8
        elif wire_type == 2:
            try:
                length, pos = _read_pb_varint(buf, pos)
            except Exception:
                break
            if pos + length > n:
                break
            out.append((field_num, wire_type, buf[pos : pos + length]))
            pos += length
        elif wire_type == 5:
            if pos + 4 > n:
                break
            out.append((field_num, wire_type, buf[pos : pos + 4]))
            pos += 4
        else:
            break
    return out


_SEND_MESSAGE_STATUS_NAMES: Dict[int, str] = {
    0: "SEND_SUCCEED",
    1: "USER_NOT_IN_CONVERSATION",
    2: "CHECK_CONV_NOT_PASS",
    3: "CHECK_MSG_NOT_PASS",
    4: "CHECK_MSG_NOT_PASS_BUT_SELF_VISIBLE",
    5: "USER_HAS_BEEN_BLOCKED",
    6: "CHECK_SUB_CONV_STATUS_ERROR",
    7: "CHECK_CONVERSATION_NOT_FOUND",
}


def _pb_signed_int(val: int) -> int:
    v = int(val) & 0xFFFFFFFFFFFFFFFF
    return v - 0x10000000000000000 if v >= 0x8000000000000000 else v


def _decode_pb_utf8(val: Any) -> str:
    if isinstance(val, (bytes, bytearray)):
        return bytes(val).decode("utf-8", errors="replace")
    return str(val or "")


def _decode_send_message_response(raw_bytes: bytes, *, http_status: int = 200) -> Dict[str, Any]:
    """
    精确解析字节跳动 IM `/v1/message/send` 的完整 Protobuf 响应（对应 im_proto.proto）：
      Response:
        3 = status_code (int32)
        4 = error_desc / message (string, 网关受理时常为 "OK")
        6 = body (ResponseBody) -> 100 = send_message_body (SendMessageResponseBody)
        7 = log_id (string)
      SendMessageResponseBody:
        1 = server_message_id (int64)
        2 = extra_info (string)
        3 = status (SendMessageStatus: 0=SEND_SUCCEED, 3=CHECK_MSG_NOT_PASS, ...)
        4 = client_message_id (string)
        5 = check_code (int64)
        6 = check_message (string)
        7 = filtered_content (string)
        8 = is_async_send (bool)
        9 = new_ticket (string)
    上游 static/Response_pb2.py 的 ResponseBody 缺少字段 100（send_message_body），
    只判断外层 error_desc == "OK" 会把业务拒发/风控/仅自己可见误判为发送成功。
    """
    outer_code = 0
    outer_msg = ""
    log_id = ""
    body_bytes: Optional[bytes] = None

    if raw_bytes:
        for fnum, wtype, val in _parse_pb_fields(raw_bytes):
            if fnum == 3 and wtype == 0:
                outer_code = _pb_signed_int(val)
            elif fnum == 4 and wtype == 2:
                outer_msg = _decode_pb_utf8(val)
            elif fnum == 6 and wtype == 2 and isinstance(val, (bytes, bytearray)):
                body_bytes = bytes(val)
            elif fnum == 7 and wtype == 2:
                log_id = _decode_pb_utf8(val)

    smb_bytes: Optional[bytes] = None
    if body_bytes:
        for fnum, wtype, val in _parse_pb_fields(body_bytes):
            if fnum == 100 and wtype == 2 and isinstance(val, (bytes, bytearray)):
                smb_bytes = bytes(val)
                break

    has_smb = smb_bytes is not None
    server_message_id = 0
    extra_info = ""
    send_status = 0
    client_message_id = ""
    check_code = 0
    check_message = ""
    filtered_content = ""
    is_async_send = False
    new_ticket = ""

    if smb_bytes:
        for fnum, wtype, val in _parse_pb_fields(smb_bytes):
            if fnum == 1 and wtype == 0:
                server_message_id = _pb_signed_int(val)
            elif fnum == 2 and wtype == 2:
                extra_info = _decode_pb_utf8(val)
            elif fnum == 3 and wtype == 0:
                send_status = _pb_signed_int(val)
            elif fnum == 4 and wtype == 2:
                client_message_id = _decode_pb_utf8(val)
            elif fnum == 5 and wtype == 0:
                check_code = _pb_signed_int(val)
            elif fnum == 6 and wtype == 2:
                check_message = _decode_pb_utf8(val)
            elif fnum == 7 and wtype == 2:
                filtered_content = _decode_pb_utf8(val)
            elif fnum == 8 and wtype == 0:
                is_async_send = bool(val)
            elif fnum == 9 and wtype == 2:
                new_ticket = _decode_pb_utf8(val)

    status_name = _SEND_MESSAGE_STATUS_NAMES.get(send_status, f"STATUS_{send_status}")
    outer_ok = (http_status == 200) and (outer_msg == "OK") and (outer_code == 0)
    inner_ok = has_smb and (send_status == 0) and (check_code == 0) and (server_message_id > 0 or is_async_send)
    ok = outer_ok and inner_ok

    err_parts: List[str] = []
    if not ok:
        if http_status != 200:
            err_parts.append(f"HTTP {http_status}")
        if outer_msg != "OK" or outer_code != 0:
            err_parts.append(f"outer={outer_code}/{outer_msg or 'EMPTY'}")
        if not has_smb:
            err_parts.append("缺少 send_message_body")
        else:
            if send_status != 0:
                err_parts.append(f"status={send_status}({status_name})")
            if check_code != 0:
                err_parts.append(f"check_code={check_code}")
            if check_message:
                err_parts.append(f"check_message={check_message[:800]}")
            if extra_info:
                err_parts.append(f"extra={extra_info[:180]}")
            if send_status == 0 and check_code == 0 and server_message_id <= 0 and not is_async_send:
                err_parts.append("server_message_id=0")

    return {
        "ok": ok,
        "status_code": 0 if ok else (send_status or check_code or outer_code or -1),
        "http_status": http_status,
        "outer_code": outer_code,
        "outer_message": outer_msg,
        "log_id": log_id,
        "has_send_body": has_smb,
        "server_message_id": str(server_message_id) if server_message_id > 0 else "",
        "client_message_id": client_message_id,
        "send_status": send_status,
        "send_status_name": status_name,
        "check_code": check_code,
        "check_message": check_message,
        "extra_info": extra_info,
        "filtered_content": filtered_content,
        "is_async_send": is_async_send,
        "new_ticket": new_ticket,
        "error": "; ".join(err_parts) if err_parts else "",
    }


def _attach_extra_browser_sdk_fields(
    auth: Any,
    *,
    aes_sign_safari: Optional[str] = None,
    ecdh_key: Optional[str] = None,
    xmst: Optional[str] = None,
) -> None:
    """挂载浏览器同步的扩展风控字段（aes_sign_safari / ecdh_key / xmst），供 IM 发信对齐 Chrome。"""
    if aes_sign_safari:
        auth._dybot_aes_sign_safari = str(aes_sign_safari).strip()
    if ecdh_key:
        auth._dybot_ecdh_key = str(ecdh_key).strip()
    if xmst:
        xmst_str = str(xmst).strip()
        auth._dybot_xmst = xmst_str
        if not getattr(auth, "_ms_cache", ""):
            auth._ms_cache = xmst_str
            auth._ms_ts = time.time()


def _install_verified_im_send(douyin_api_mod: Any, DouyinAPI: Any) -> None:
    """用解码 SendMessageResponseBody + 对齐 Chrome IM 请求头的实现替换上游 _send_message_raw（不改动 vendor/）。"""
    if getattr(DouyinAPI, "_dybot_verified_send_installed", False):
        return

    @staticmethod
    def _verified_send_message_raw(
        auth,
        conversation_id,
        conversation_short_id,
        ticket,
        message_type,
        content,
        *,
        ext=None,
        mentioned_users=None,
        client_message_id=None,
        **kwargs,
    ):
        url = "https://imapi.douyin.com/v1/message/send"
        headers = douyin_api_mod.HeaderBuilder().build(douyin_api_mod.HeaderType.PROTOBUF)
        # 对齐 Chrome 实录：imapi.douyin.com 相对 www.douyin.com 是跨子域 same-site，必须带 origin
        headers.set_header("origin", "https://www.douyin.com")
        headers.set_header("referer", "https://www.douyin.com/")
        headers.set_header("sec-fetch-site", "same-site")
        headers.with_bd("/v1/message/send", auth)

        # 若会话带有浏览器同步的 aes_sign_safari，则重建完整 6 字段 bd-ticket-guard-client-data（与 Chrome 636B 一致）
        aes_sign_safari = str(getattr(auth, "_dybot_aes_sign_safari", "") or "").strip()
        if aes_sign_safari and getattr(auth, "ticket", None) and getattr(auth, "ts_sign", None):
            try:
                from utils.bd_ticket import get_req_sign_hmac  # type: ignore

                ecdh_b64 = str(getattr(auth, "_dybot_ecdh_key", "") or "").strip()
                ecdh_bytes = base64.b64decode(ecdh_b64) if ecdh_b64 else auth.ecdh_key(aid=6383, origin="https://www.douyin.com")
                ts_now = int(time.time())
                res_sign = f"ticket={auth.ticket}&path=/v1/message/send&timestamp={ts_now}"
                cd_obj = {
                    "ts_sign": auth.ts_sign,
                    "req_content": "ticket,path,timestamp",
                    "req_sign": get_req_sign_hmac(res_sign, ecdh_bytes),
                    "aes_sign_safari": aes_sign_safari,
                    "timestamp": ts_now,
                    "t_trust": 1,
                }
                headers.set_header(
                    "bd-ticket-guard-client-data",
                    base64.b64encode(json.dumps(cd_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).decode("ascii"),
                )
            except Exception:
                pass

        identity_token, identity_device_id = DouyinAPI.get_identity_security_token(auth)
        request_proto = douyin_api_mod.ProtoBuilder.build_send_message_request(
            auth,
            conversation_id,
            conversation_short_id,
            ticket,
            content=content,
            message_type=message_type,
            ext=ext,
            mentioned_users=mentioned_users,
            client_message_id=client_message_id,
            identity_security_token=identity_token,
            identity_security_device_id=identity_device_id,
        )
        # 对齐真实 Chrome PC IM 线格式（抓包实测 auth_type=1, build_number 无末尾 B, referer=""）
        request_proto.auth_type = 1
        request_proto.build_number = "0d50935:feat/pc-im-group"
        request_proto.headers["referer"] = ""
        conv_type = kwargs.get("conversation_type")
        if conv_type in (1, 2):
            request_proto.body.send_message_body.conversation_type = int(conv_type)

        ms_token = str(getattr(auth, "_dybot_xmst", "") or "") or auth.msToken
        params = {"msToken": ms_token}
        params["a_bogus"] = douyin_api_mod.generate_a_bogus(
            douyin_api_mod.splice_url(params), host="www.douyin.com"
        )
        params["verifyFp"] = auth.cookie["s_v_web_id"]
        params["fp"] = auth.cookie["s_v_web_id"]
        resp = douyin_api_mod.requests.post(
            url,
            params=params,
            headers=headers.get(),
            verify=False,
            cookies=auth.cookie,
            data=request_proto.SerializeToString(),
        )
        ct = str((resp.headers or {}).get("content-type") or "").lower()
        if hasattr(douyin_api_mod, "check_risk_response") and (
            "json" in ct or "html" in ct or int(getattr(resp, "status_code", 200)) != 200
        ):
            douyin_api_mod.check_risk_response(resp)

        verdict = _decode_send_message_response(resp.content or b"", http_status=int(getattr(resp, "status_code", 200)))
        new_ticket = str(verdict.get("new_ticket") or "").strip()
        if new_ticket:
            with _state_lock:
                st = _conv_cache.get(str(conversation_id))
                if st is not None:
                    st.ticket = new_ticket

        if verdict["ok"]:
            _log.info(
                "[im/send] confirmed conv=%s msg_type=%s server_msg_id=%s status=%s check_code=%s log_id=%s",
                conversation_id,
                message_type,
                verdict.get("server_message_id") or "-",
                verdict.get("send_status"),
                verdict.get("check_code"),
                verdict.get("log_id") or "-",
            )
            return verdict

        _log.warning(
            "[im/send] rejected conv=%s msg_type=%s http=%s outer=%s/%s has_body=%s status=%s(%s) check_code=%s check_message=%s extra=%s server_msg_id=%s log_id=%s",
            conversation_id,
            message_type,
            verdict.get("http_status"),
            verdict.get("outer_code"),
            verdict.get("outer_message") or "-",
            verdict.get("has_send_body"),
            verdict.get("send_status"),
            verdict.get("send_status_name"),
            verdict.get("check_code"),
            (verdict.get("check_message") or "-")[:800],
            (verdict.get("extra_info") or "-")[:240],
            verdict.get("server_message_id") or "0",
            verdict.get("log_id") or "-",
        )
        # 若会话 ticket 或身份安全 token 可能失效，清理缓存以便下次发信刷新
        combined_hint = f"{verdict.get('check_message', '')} {verdict.get('extra_info', '')}".lower()
        if verdict.get("send_status") in (2, 7) or any(k in combined_hint for k in ("ticket", "token", "expired")):
            if not new_ticket:
                with _state_lock:
                    st = _conv_cache.get(str(conversation_id))
                    if st is not None:
                        st.ticket = ""
            try:
                auth.identity_security_token_ts = 0
            except Exception:
                pass
        return verdict

    DouyinAPI._send_message_raw = _verified_send_message_raw
    DouyinAPI._dybot_verified_send_installed = True


def _classify_im_send_error(res: Any) -> Tuple[str, str]:
    if isinstance(res, dict):
        err = str(res.get("error") or res.get("check_message") or res.get("extra_info") or res)
        check_msg = str(res.get("check_message") or "")
        hint = f"{check_msg} {res.get('extra_info', '')} {err}".lower()
        if res.get("send_status") == 3 and (res.get("check_code") == 2 or '"status_code":8610' in check_msg.replace(" ", "") or "8610" in check_msg):
            return "E_IM_RISK_8610", err
        if any(k in hint for k in ("人机", "二次验证", "bdturing", "captcha", "verify", "验证")):
            return "E_CHALLENGE_REQUIRED", err
        if res.get("send_status") in (2, 7) or any(k in hint for k in ("ticket", "cookie", "session", "expired")):
            return "E_COOKIE_EXPIRED", err
        return "E_SPIDER_RISK", err
    return "E_SPIDER_RISK", str(res)


def _is_im_send_ok(res: Any) -> bool:
    if res is True:
        return True
    if isinstance(res, dict):
        if "ok" in res:
            return res.get("ok") is True
        return res.get("status_code") == 0
    return False


def _extract_pb_ext_map(raw_msg_bytes: bytes) -> Dict[str, str]:
    """
    从 MessageBody 的未知字段中提取 Protobuf map<string, string>（ext 字典），
    覆盖群聊 @ 的 `s:mentioned_users` 以及卡片消息的 `a:share_item_id` 等关键字段。
    """
    if not raw_msg_bytes:
        return {}
    out: Dict[str, str] = {}
    for _fnum, wtype, val in _parse_pb_fields(raw_msg_bytes):
        if wtype != 2 or not isinstance(val, (bytes, bytearray)) or len(val) < 4:
            continue
        sub = _parse_pb_fields(bytes(val))
        k_str: Optional[str] = None
        v_str: Optional[str] = None
        for sf, sw, sv in sub:
            if sw == 2 and isinstance(sv, (bytes, bytearray)):
                try:
                    decoded = bytes(sv).decode("utf-8")
                except Exception:
                    continue
                if sf == 1 and k_str is None:
                    k_str = decoded
                elif sf == 2 and v_str is None:
                    v_str = decoded
        if k_str and v_str is not None:
            out[k_str] = v_str
    return out


def _extract_mentions_from_ext(ext_map: Dict[str, str]) -> List[str]:
    mentions: List[str] = []
    for k_str, v_str in ext_map.items():
        if "mention" not in k_str.lower() or not v_str:
            continue
        raw_v = v_str.strip()
        candidates: List[str] = []
        if raw_v.startswith("["):
            try:
                arr = json.loads(raw_v)
                if isinstance(arr, list):
                    candidates = [str(x).strip() for x in arr]
            except Exception:
                candidates = raw_v.strip("[]").split(",")
        else:
            candidates = raw_v.replace(";", ",").split(",")
        for c in candidates:
            uid = c.strip().strip('"').strip("'")
            if uid and uid.isdigit() and uid not in mentions:
                mentions.append(uid)
    return mentions


def _extract_pb_ext_mentions(raw_msg_bytes: bytes) -> List[str]:
    return _extract_mentions_from_ext(_extract_pb_ext_map(raw_msg_bytes))


def _extract_pb_content_fallback(raw_msg_bytes: bytes, ext_map: Dict[str, str]) -> Dict[str, Any]:
    """
    当新版抖音 IM 卡片（如 msg_type=77 图文单张分享）把正文放在 content_pb 未知字节字段、
    而 field 8 (content) 为空时，从 ext（a:share_item_id）及未知字段中补齐 itemId 与图片 URL。
    """
    fallback: Dict[str, Any] = {}
    for key in ("a:share_item_id", "share_item_id", "a:item_id", "item_id", "aweme_id"):
        v = str(ext_map.get(key) or "").strip()
        if v and re.fullmatch(r"\d{10,22}", v):
            fallback["itemId"] = v
            break
    if not raw_msg_bytes:
        return fallback
    urls: List[str] = []
    for fnum, wtype, val in _parse_pb_fields(raw_msg_bytes):
        if fnum <= 8 or wtype != 2 or not isinstance(val, (bytes, bytearray)) or len(val) < 16:
            continue
        blob = bytes(val)
        # 1) 若某未知字段本身是 JSON 对象
        if blob.startswith(b"{") and blob.endswith(b"}"):
            try:
                parsed = json.loads(blob.decode("utf-8"))
                if isinstance(parsed, dict):
                    fallback.update(parsed)
                    continue
            except Exception:
                pass
        # 2) 从二进制 Protobuf（如 content_pb）中无损扫描明文 URL 与作品 ID
        for m in re.finditer(rb"https://[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+", blob):
            u = m.group(0).decode("ascii", errors="ignore")
            if "douyinpic.com" in u and u not in urls:
                urls.append(u)
        if "itemId" not in fallback:
            m_id = re.search(rb"\b(7\d{18})\b", blob)
            if m_id:
                fallback["itemId"] = m_id.group(1).decode("ascii")
    if urls and "cover_url_v2" not in fallback and "cover_url" not in fallback:
        # 优先挑非头像的分享图 URL
        non_avatar = [u for u in urls if "aweme-avatar" not in u and "100x100" not in u]
        picked_url = non_avatar[-1] if non_avatar else urls[0]
        fallback["cover_url_v2"] = {"url_list": [picked_url]}
    return fallback


def _extract_im_payload(
    msg_type: int, content: Dict[str, Any]
) -> Tuple[str, Optional[str], Optional[str], List[str], List[Dict[str, Any]]]:
    """从 IM 消息 JSON 中提取可读文本、媒体类型、作品 ID、@UID 列表与结构化附件。"""
    mentions: List[str] = []
    for item in content.get("richTextInfos") or []:
        if isinstance(item, dict):
            uid = str(item.get("mentioned_uid") or item.get("uid") or item.get("user_id") or "").strip()
            if uid:
                mentions.append(uid)
    for uid in content.get("mentioned_users") or []:
        s = str(uid).strip()
        if s and s not in mentions:
            mentions.append(s)

    work_id: Optional[str] = None
    for key in ("itemId", "item_id", "aweme_id", "awemeId", "origin_item_id"):
        val = content.get(key)
        if val:
            work_id = str(val).strip()
            break
    if not work_id and isinstance(content.get("aweme"), dict):
        aw = content["aweme"]
        for key in ("aweme_id", "itemId", "item_id"):
            if aw.get(key):
                work_id = str(aw[key]).strip()
                break

    attachments: List[Dict[str, Any]] = []
    if msg_type == 7:
        return str(content.get("text") or "").strip(), None, work_id, mentions, attachments
    if msg_type == 5:
        url = _pick_first_url(content.get("url") or content.get("animate_url") or content.get("static_url") or content.get("resource_url"))
        label = str(content.get("display_name") or content.get("text") or "").strip()
        att: Dict[str, Any] = {
            "kind": "emoji",
            "url": url or None,
            "label": label or None,
            "width": content.get("width") or None,
            "height": content.get("height") or None,
            "stickerMeta": content,
        }
        attachments.append(att)
        return (f"[表情:{label}]" if label else "[表情]"), "emoji", work_id, mentions, attachments
    if msg_type in (17, 109):
        res_url = content.get("resource_url") or content.get("audio_url") or content.get("voice_url")
        url = _pick_first_url(res_url)
        skey = str((res_url or {}).get("skey") or "") if isinstance(res_url, dict) else ""
        attachments.append(
            {
                "kind": "voice",
                "url": url or None,
                "skey": skey or None,
                "encrypted": bool(skey),
                "label": str(content.get("duration") or "") or None,
            }
        )
        return "[语音]", "voice", work_id, mentions, attachments
    if msg_type == 27:
        res_url = content.get("resource_url") or content.get("image_url") or content.get("pic_url")
        url = _pick_first_url(res_url)
        skey = str((res_url or {}).get("skey") or "") if isinstance(res_url, dict) else ""
        attachments.append(
            {
                "kind": "image",
                "url": url or None,
                "skey": skey or None,
                "encrypted": bool(skey),
                "width": content.get("cover_width") or content.get("width") or None,
                "height": content.get("cover_height") or content.get("height") or None,
            }
        )
        return "[图片]", "image", work_id, mentions, attachments
    if msg_type == 30:
        poster = content.get("poster") or {}
        url = _pick_first_url(poster)
        attachments.append(
            {
                "kind": "video",
                "url": url or None,
                "width": content.get("width") or None,
                "height": content.get("height") or None,
            }
        )
        return "[视频]", "video-card", work_id, mentions, attachments
    if msg_type in (8, 77, 110, 168) or work_id:
        is_photos = msg_type == 77 or content.get("awemeType") == 68 or content.get("aweme_type") == 68
        title = str(
            content.get("content_title")
            or content.get("title")
            or content.get("desc")
            or content.get("content_name")
            or ""
        ).strip()
        # 抖音图集分享指定第 N 张图时，image_index 为 0-based，cover_url_v2 为该指定张的原图
        raw_img_idx = content.get("image_index")
        shared_image_index: Optional[int] = None
        if is_photos and raw_img_idx is not None and str(raw_img_idx).lstrip("-").isdigit():
            idx_int = int(raw_img_idx)
            if idx_int >= 0:
                shared_image_index = idx_int + 1
        cover = _pick_first_url(
            (content.get("cover_url_v2") if shared_image_index else None)
            or content.get("cover_url")
            or content.get("content_thumb")
            or content.get("cover")
        )
        card_att: Dict[str, Any] = {
            "kind": "video-card",
            "url": cover or None,
            "workId": work_id,
            "label": title or None,
        }
        if shared_image_index is not None:
            card_att["imageIndex"] = shared_image_index
        attachments.append(card_att)
        prefix = f"[图文分享 第{shared_image_index}张]" if (is_photos and shared_image_index) else ("[图文分享]" if is_photos else "[视频分享]")
        return (f"{prefix} {title}".strip() if title else prefix), "video-card", work_id, mentions, attachments
    if msg_type == 26:
        title = str(content.get("title") or content.get("desc") or "").strip()
        link = str(content.get("link_url") or content.get("url") or "").strip()
        label = " ".join(x for x in (title, link) if x).strip()
        return (f"[链接分享] {label}".strip() if label else "[链接分享]"), None, work_id, mentions, attachments
    if msg_type == 25:
        name = str(content.get("name") or content.get("nickname") or "").strip()
        uid = str(content.get("uid") or "").strip()
        label = f"{name}({uid})" if name and uid else (name or uid)
        return (f"[名片分享] {label}".strip() if label else "[名片分享]"), None, work_id, mentions, attachments
    if msg_type == 6:
        name = str(content.get("file_name") or content.get("name") or "").strip()
        attachments.append({"kind": "file", "label": name or None})
        return (f"[文件] {name}".strip() if name else "[文件]"), None, work_id, mentions, attachments
    text = str(content.get("text") or content.get("hint") or "").strip()
    return text, None, work_id, mentions, attachments


_ws_stop_event = threading.Event()


def _stop_ws_receiver() -> None:
    global _ws_receiver, _ws_thread, _ws_connected
    _ws_stop_event.set()
    with _state_lock:
        recv = _ws_receiver
        _ws_receiver = None
        _ws_thread = None
        _ws_connected = False
    if recv is not None:
        try:
            recv.stop()
        except Exception:
            pass


def _start_ws_receiver(auth: Any) -> None:
    global _ws_receiver, _ws_thread, _ws_connected, _ws_last_error
    mods = _load_spider_modules()
    if isinstance(mods, Exception):
        return
    cookie = getattr(auth, "cookie", None) or {}
    if not cookie.get("sessionid"):
        return

    _stop_ws_receiver()
    stop_evt = threading.Event()
    global _ws_stop_event
    _ws_stop_event = stop_evt
    DouyinRecvMsg = mods["DouyinRecvMsg"]
    Live_pb2 = mods["Live_pb2"]
    Response_pb2 = mods["Response_pb2"]

    class _BridgeRecvMsg(DouyinRecvMsg):
        def on_open(self, ws):
            global _ws_connected, _ws_last_error
            self._opened = True
            _ws_connected = True
            _ws_last_error = ""
            _log.info("[ws] avatar Douyin IM WebSocket connected")

        def on_close(self, ws, close_status_code, close_msg):
            global _ws_connected
            _ws_connected = False
            self._should_reconnect = True
            _log.warning("[ws] avatar WebSocket closed code=%s msg=%s", close_status_code, str(close_msg or "")[:160])

        def on_error(self, ws, error):
            global _ws_connected, _ws_last_error
            _ws_connected = False
            _ws_last_error = str(error)
            self._should_reconnect = True
            _log.warning("[ws] avatar WebSocket error: %s", str(error)[:200])

        def start(self):
            backoff = self.RECONNECT_BACKOFF_START
            while not self._stopped and not stop_evt.is_set():
                self._should_reconnect = False
                self._opened = False
                self.ws = self._new_ws()
                try:
                    self.ws.run_forever(
                        origin="https://www.douyin.com",
                        ping_interval=30,
                        ping_timeout=10,
                    )
                except Exception as exc:
                    _log.warning("[ws] run_forever exception: %s", str(exc)[:200])
                finally:
                    try:
                        if self.ws is not None:
                            self.ws.close()
                    except Exception:
                        pass
                if self._stopped or stop_evt.is_set():
                    break
                if self._opened:
                    backoff = self.RECONNECT_BACKOFF_START
                _log.info("[ws] reconnecting avatar WebSocket in %.0fs", backoff)
                if stop_evt.wait(backoff):
                    break
                backoff = min(self.RECONNECT_BACKOFF_MAX, backoff * 2)

        def on_message(self, ws, message):
            try:
                frame = Live_pb2.PushFrame()
                frame.ParseFromString(message)
                if frame.payloadType != "pb":
                    return
                response = Response_pb2.Response()
                response.ParseFromString(frame.payload)
                notify = response.body.new_message_notify
                msg = notify.message
                conv_id = str(msg.conversation_id or notify.conversation_id or "").strip()
                if not conv_id:
                    return
                msg_type = int(msg.message_type or 0)
                if msg_type == 50001:
                    return  # 已读回执不作为新消息
                try:
                    content_obj = json.loads(msg.content) if msg.content else {}
                except Exception:
                    content_obj = {"text": str(msg.content or "")}
                if not isinstance(content_obj, dict):
                    content_obj = {"text": str(content_obj)}

                raw_pb_bytes = b""
                ext_map: Dict[str, str] = {}
                try:
                    raw_pb_bytes = msg.SerializeToString()
                    ext_map = _extract_pb_ext_map(raw_pb_bytes)
                except Exception:
                    pass

                # 当 msg.content 为空或缺少 itemId（如 msg_type=77 图文单张分享走 content_pb）时，
                # 从 ext (a:share_item_id) 与未知字段补全 content_obj
                if not content_obj or (msg_type in (8, 77, 110, 168) and not any(content_obj.get(k) for k in ("itemId", "item_id", "aweme_id", "awemeId"))):
                    fb = _extract_pb_content_fallback(raw_pb_bytes, ext_map)
                    for k, v in fb.items():
                        if k not in content_obj or not content_obj.get(k):
                            content_obj[k] = v

                text, media_kind, work_id, mentions, attachments = _extract_im_payload(msg_type, content_obj)
                # 从 Protobuf MessageBody 未知字段（ext map）补充提取真实 @ UID（如 s:mentioned_users）
                try:
                    for pb_uid in _extract_mentions_from_ext(ext_map):
                        if pb_uid not in mentions:
                            mentions.append(pb_uid)
                except Exception:
                    pass
                if not text and not attachments:
                    if msg_type not in (0, 1, 50001):
                        _log.info(
                            "[ws] ignored msg_type=%s conv=%s keys=%s",
                            msg_type,
                            conv_id,
                            list(content_obj.keys())[:12],
                        )
                    return

                conv_type = int(msg.conversation_type or notify.conversation_type or 1)
                is_group = conv_type == 2 or conv_id.startswith("0:2:") or conv_id.startswith("2:")
                short_id = int(msg.conversation_short_id or 0)
                seq = str(msg.server_message_id or msg.index_in_conversation or int(time.time() * 1000))
                sender_id = str(msg.sender or "").strip()
                now_ms = int(time.time() * 1000)

                msg_row: Dict[str, Any] = {
                    "seq": seq,
                    "at": now_ms,
                    "senderId": sender_id or None,
                    "text": text,
                }
                if mentions:
                    msg_row["mentionedUserIds"] = mentions
                if media_kind:
                    msg_row["mediaKind"] = media_kind
                if attachments:
                    msg_row["attachments"] = attachments

                with _state_lock:
                    st = _conv_cache.get(conv_id)
                    if st is None:
                        st = _ConvState(
                            conversation_id=conv_id,
                            conversation_short_id=short_id,
                            conversation_type=conv_type,
                            is_group=is_group,
                        )
                        _conv_cache[conv_id] = st
                    if short_id:
                        st.conversation_short_id = short_id
                    st.conversation_type = conv_type
                    st.is_group = is_group
                    st.last_message_id = seq
                    st.last_sender_id = sender_id
                    st.updated_at = now_ms
                    st.messages.append(msg_row)

                _broadcast_event(
                    "avatar",
                    {
                        "type": "group" if is_group else "dm",
                        "conversationId": conv_id,
                        "groupId": conv_id if is_group else None,
                        "isGroup": is_group,
                        "seq": seq,
                        "senderId": sender_id,
                        "text": text,
                        "mentionedUserIds": mentions or None,
                        "workId": work_id,
                        "attachments": attachments or None,
                        "at": now_ms,
                    },
                )
            except Exception as exc:
                global _ws_last_error
                _ws_last_error = f"parse_error: {exc}"

    def _runner() -> None:
        global _ws_receiver, _ws_connected, _ws_last_error
        delay = 3.0
        while not stop_evt.is_set():
            try:
                receiver = _BridgeRecvMsg(auth, auto_reconnect=True)
            except Exception as exc:
                _ws_last_error = f"init_error: {exc}"
                if stop_evt.wait(delay):
                    return
                delay = min(30.0, delay * 2)
                continue
            with _state_lock:
                if stop_evt.is_set():
                    try:
                        receiver.stop()
                    except Exception:
                        pass
                    return
                _ws_receiver = receiver
            try:
                receiver.start()
            except Exception as exc:
                _ws_connected = False
                _ws_last_error = f"run_error: {exc}"
            if stop_evt.wait(5.0):
                return

    t = threading.Thread(target=_runner, name="douyin-spider-ws-avatar", daemon=True)
    with _state_lock:
        _ws_thread = t
    t.start()


# ---------------------------------------------------------------------------
# 扫码登录会话（直接调用上游 DYLoginApi.qrcode_login，支持 60s 自动刷新换码）
# ---------------------------------------------------------------------------

class _QrCancelled(Exception):
    pass


@dataclass
class _QrSession:
    session_id: str
    role: str
    status: str = "starting"  # starting | pending | scanned | throttled | confirmed | expired | error | cancelled
    qr_url: str = ""
    qr_image_data_url: str = ""
    uid: str = ""
    error: str = ""
    created_at: int = field(default_factory=lambda: int(time.time() * 1000))
    updated_at: int = field(default_factory=lambda: int(time.time() * 1000))
    ready_event: threading.Event = field(default_factory=threading.Event)
    cancel_event: threading.Event = field(default_factory=threading.Event)


_qr_sessions: Dict[str, _QrSession] = {}


def _render_qr_data_url(qr_url: str) -> str:
    import qrcode  # type: ignore

    qr = qrcode.QRCode(border=2, box_size=8)
    qr.add_data(qr_url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/png;base64,{b64}"


def _start_qr_session(role: str, timeout: int = 240) -> _QrSession:
    mods = _require_modules()
    DYLoginApi = mods["DYLoginApi"]

    with _state_lock:
        prev = _qr_sessions.get(role)
        if prev is not None and prev.status in ("starting", "pending", "scanned", "throttled"):
            prev.status = "cancelled"
            prev.cancel_event.set()
            prev.ready_event.set()
        session = _QrSession(session_id=uuid.uuid4().hex[:16], role=role)
        _qr_sessions[role] = session

    class _BridgeLoginApi(DYLoginApi):
        def get_qrcode(self, auth):
            if session.cancel_event.is_set():
                raise _QrCancelled("qr session cancelled")
            return super().get_qrcode(auth)

        def check_qrcode(self, auth, token):
            if session.cancel_event.is_set():
                raise _QrCancelled("qr session cancelled")
            res = super().check_qrcode(auth, token)
            data = (res or {}).get("data") or {}
            if data.get("error_code") == 7:
                session.status = "throttled"
                session.updated_at = int(time.time() * 1000)
            else:
                st = data.get("status")
                if st == "scanned":
                    session.status = "scanned"
                    session.updated_at = int(time.time() * 1000)
                elif st == "new" and session.status not in ("scanned", "confirmed"):
                    session.status = "pending"
            return res

    def _on_qrcode(qr_url: str) -> None:
        if session.cancel_event.is_set():
            return
        try:
            data_url = _render_qr_data_url(qr_url)
        except Exception:
            data_url = ""
        session.qr_url = qr_url
        session.qr_image_data_url = data_url
        session.status = "pending"
        session.updated_at = int(time.time() * 1000)
        session.ready_event.set()

    def _worker() -> None:
        try:
            api = _BridgeLoginApi()
            auth = api.qrcode_login(
                timeout=timeout,
                show_qr=False,
                on_qrcode=_on_qrcode,
            )
            if session.cancel_event.is_set():
                return
            # 补齐 web_sign_token / UIFID（与 DouyinAuth.from_cookie 保持一致）
            if not auth.cookie.get("web_sign_token") or not auth.cookie.get("UIFID"):
                try:
                    DYLoginApi._collect_web_sign_token(auth)
                except Exception:
                    pass
            auth.ensure_http_session()
            uid, sec_uid = _resolve_identity(mods, auth)
            record = _extract_auth_record(auth, source="qrcode", uid=uid, sec_uid=sec_uid)
            _save_cred(role, record)
            with _state_lock:
                _auth_cache[role] = auth
                _auth_meta[role] = {
                    "uid": uid,
                    "sec_uid": sec_uid,
                    "source": "qrcode",
                    "updated_at": record["updated_at"],
                }
            if role == "avatar":
                _start_ws_receiver(auth)
            session.uid = uid
            session.status = "confirmed"
            session.updated_at = int(time.time() * 1000)
            session.ready_event.set()
        except _QrCancelled:
            session.status = "cancelled"
            session.updated_at = int(time.time() * 1000)
            session.ready_event.set()
        except TimeoutError:
            session.status = "expired"
            session.error = "扫码超时，请重新获取二维码"
            session.updated_at = int(time.time() * 1000)
            session.ready_event.set()
        except Exception as exc:
            session.status = "error"
            session.error = str(exc)
            session.updated_at = int(time.time() * 1000)
            session.ready_event.set()

    threading.Thread(target=_worker, name=f"douyin-qr-{role}-{session.session_id}", daemon=True).start()
    return session


# ---------------------------------------------------------------------------
# FastAPI 生命周期
# ---------------------------------------------------------------------------

@asynccontextmanager
async def _lifespan(_app: FastAPI):
    global _main_loop
    _main_loop = asyncio.get_running_loop()
    # 启动时如果已有落盘或环境变量中的 avatar 凭证，自动恢复长连接
    avatar_auth = _load_or_build_auth("avatar", allow_missing=True)
    if avatar_auth is not None:
        _start_ws_receiver(avatar_auth)
    _load_or_build_auth("owner", allow_missing=True)
    yield
    _stop_ws_receiver()


app = FastAPI(title="dybot DouYin_Spider Sidecar", version="0.2.0", lifespan=_lifespan)


# ---------------------------------------------------------------------------
# 鉴权与扫码登录接口
# ---------------------------------------------------------------------------

def _role_status(role: str) -> Dict[str, Any]:
    mods = _load_spider_modules()
    spider_loaded = not isinstance(mods, Exception)
    auth = _load_or_build_auth(role, allow_missing=True) if spider_loaded else None
    with _state_lock:
        meta = dict(_auth_meta.get(role) or {})
        qr = _qr_sessions.get(role)
    if auth is not None:
        summary = _summarize_auth(role, auth, meta)
    else:
        summary = {
            "role": role,
            "loggedIn": False,
            "hasCookie": False,
            "hasUifid": False,
            "hasSession": False,
            "hasTicket": False,
            "hasDtrait": False,
            "uid": "",
            "secUid": "",
            "source": "",
            "updatedAt": None,
        }
    summary["spiderLoaded"] = spider_loaded
    summary["qrStatus"] = qr.status if qr else "idle"
    if role == "avatar":
        summary["wsConnected"] = _ws_connected
        if _ws_last_error:
            summary["wsLastError"] = _ws_last_error
    return summary


@app.get("/health")
async def health(role: str = Query("avatar")):
    role = _validate_role(role)
    st = _role_status(role)
    return {
        "ok": st["spiderLoaded"],
        "role": role,
        "loggedIn": st["loggedIn"],
        "uid": st["uid"],
        "hasCookie": st["hasCookie"],
        "hasUifid": st["hasUifid"],
        "hasTicket": st["hasTicket"],
        "hasDtrait": st["hasDtrait"],
        "wsConnected": st.get("wsConnected", False),
        "source": st["source"],
        "note": (
            f"DouYin_Spider ready (source={st['source'] or 'unknown'}, uid={st['uid'] or '-'})"
            if st["loggedIn"]
            else f"未登录（可在 DSH 面板点击扫码登录；spider_loaded={st['spiderLoaded']}）"
        ),
    }


@app.get("/auth/status")
async def auth_status():
    mods = _load_spider_modules()
    return {
        "ok": not isinstance(mods, Exception),
        "spiderLoaded": not isinstance(mods, Exception),
        "spiderError": str(mods) if isinstance(mods, Exception) else None,
        "owner": _role_status("owner"),
        "avatar": _role_status("avatar"),
    }


@app.post("/auth/qr")
async def start_qr_login(role: str = Query("avatar"), timeout: int = Query(240)):
    role = _validate_role(role)
    session = _start_qr_session(role, timeout=max(60, min(600, timeout)))
    # 最多短等 3 秒；bootstrap_auth() + challenge_template 通常需要 15-30 秒，
    # 立即返回 status=starting 交由前端每 2 秒轮询 /auth/qr/status，避免网关长连接超时。
    await asyncio.to_thread(session.ready_event.wait, 3.0)
    if session.status == "error":
        return JSONResponse(
            status_code=502,
            content={"ok": False, "role": role, "sessionId": session.session_id, "status": "error", "error": session.error},
        )
    return {
        "ok": True,
        "role": role,
        "sessionId": session.session_id,
        "status": session.status,
        "qrUrl": session.qr_url,
        "qrImageDataUrl": session.qr_image_data_url,
        "updatedAt": session.updated_at,
    }


@app.get("/auth/qr/status")
async def get_qr_status(role: str = Query("avatar"), sessionId: Optional[str] = Query(None)):
    role = _validate_role(role)
    with _state_lock:
        session = _qr_sessions.get(role)
    if session is None or (sessionId and session.session_id != sessionId):
        st = _role_status(role)
        return {
            "ok": True,
            "role": role,
            "sessionId": sessionId or "",
            "status": "idle",
            "loggedIn": st["loggedIn"],
            "uid": st["uid"],
        }
    return {
        "ok": True,
        "role": role,
        "sessionId": session.session_id,
        "status": session.status,
        "qrUrl": session.qr_url,
        "qrImageDataUrl": session.qr_image_data_url,
        "uid": session.uid,
        "error": session.error or None,
        "updatedAt": session.updated_at,
        "loggedIn": session.status == "confirmed" or _role_status(role)["loggedIn"],
    }


@app.delete("/auth/session")
async def logout_session(role: str = Query("avatar")):
    role = _validate_role(role)
    with _state_lock:
        qr = _qr_sessions.get(role)
        if qr is not None:
            qr.status = "cancelled"
            qr.cancel_event.set()
        _auth_cache.pop(role, None)
        _auth_meta.pop(role, None)
    if role == "avatar":
        _stop_ws_receiver()
        with _state_lock:
            _conv_cache.clear()
    _delete_cred(role)
    return {"ok": True, "role": role, "loggedIn": False}


def _parse_sdk_json_field(raw: Any) -> Dict[str, Any]:
    if not raw:
        return {}
    try:
        outer = json.loads(raw) if isinstance(raw, str) else raw
        if isinstance(outer, dict) and "data" in outer:
            inner = outer["data"]
            parsed = json.loads(inner) if isinstance(inner, str) else inner
            return parsed if isinstance(parsed, dict) else {}
        return outer if isinstance(outer, dict) else {}
    except Exception:
        return {}


@app.post("/auth/import")
async def import_browser_session(body: Dict[str, Any]):
    """导入同会话浏览器凭证（Cookie + security-sdk ticket/ts_sign/client_cert/private_key）并持久化。"""
    role = _validate_role(str(body.get("role") or ""))
    cookies = str(body.get("cookies") or "").strip()
    if not cookies:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_COOKIES", "error": "缺少 cookies"})

    mods = _require_modules()
    DouyinAuth = mods["DouyinAuth"]

    wp = _parse_sdk_json_field(body.get("webProtect"))
    cs = _parse_sdk_json_field(body.get("cryptSdk"))
    ticket = str(body.get("ticket") or wp.get("ticket") or "").strip() or None
    ts_sign = str(body.get("tsSign") or body.get("ts_sign") or wp.get("ts_sign") or "").strip() or None
    client_cert = str(body.get("clientCert") or body.get("client_cert") or wp.get("client_cert") or "").strip() or None
    private_key = str(body.get("privateKey") or body.get("private_key") or cs.get("ec_privateKey") or wp.get("private_key") or "").strip() or None
    aes_sign_safari = str(body.get("aesSignSafari") or body.get("aes_sign_safari") or wp.get("aes_sign_safari") or "").strip() or None
    ecdh_key = str(body.get("ecdhKey") or body.get("ecdh_key") or wp.get("ecdh_key") or "").strip() or None
    xmst = str(body.get("xmst") or body.get("msToken") or "").strip() or None
    dtrait_blob = str(body.get("dtraitBlob") or body.get("dtrait_blob") or "").strip() or None
    source = str(body.get("source") or "browser-sync").strip()

    try:
        auth = await asyncio.to_thread(
            DouyinAuth.from_cookie,
            cookies,
            ticket=ticket,
            ts_sign=ts_sign,
            client_cert=client_cert,
            private_key=private_key,
            dtrait_blob=dtrait_blob,
            bootstrap_creator=False,
        )
        _attach_extra_browser_sdk_fields(
            auth,
            aes_sign_safari=aes_sign_safari,
            ecdh_key=ecdh_key,
            xmst=xmst,
        )
        uid, sec_uid = await asyncio.to_thread(_resolve_identity, mods, auth)
    except Exception as exc:
        return JSONResponse(status_code=502, content={"ok": False, "code": "E_IMPORT_FAILED", "error": f"导入凭证失败: {exc}"})

    record = _extract_auth_record(auth, source=source, uid=uid, sec_uid=sec_uid)
    _save_cred(role, record)
    with _state_lock:
        qr = _qr_sessions.get(role)
        if qr is not None and qr.status in ("starting", "pending", "scanned", "throttled"):
            qr.status = "cancelled"
            qr.cancel_event.set()
        _auth_cache[role] = auth
        _auth_meta[role] = {
            "uid": uid,
            "sec_uid": sec_uid,
            "source": source,
            "updated_at": record["updated_at"],
        }
    if role == "avatar":
        _start_ws_receiver(auth)
    st = _role_status(role)
    return {"ok": True, **st}


# ---------------------------------------------------------------------------
# SSE 实时事件流 + 内部推送
# ---------------------------------------------------------------------------

@app.get("/events")
async def events(request: Request, role: str = Query("avatar")):
    role = _validate_role(role)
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
    role = _validate_role(str(body.get("role") or "avatar"))
    encoded = json.dumps(body, ensure_ascii=False)
    delivered = 0
    for q in list(_event_queues.get(role, [])):
        try:
            q.put_nowait(encoded)
            delivered += 1
        except asyncio.QueueFull:
            pass
    return {"ok": True, "delivered": delivered}


# ---------------------------------------------------------------------------
# 评论 / 作品 / 通知 / 会话（全部对齐 cv-cat/DouYin_Spider 真实方法签名）
# ---------------------------------------------------------------------------

def _extract_video_play_url(video_obj: Any) -> Optional[str]:
    """从抖音 video 对象提取首个可用 MP4 播放地址（兼容 play_addr / bit_rate / download_addr）。"""
    if not isinstance(video_obj, dict):
        return None
    play_urls = ((video_obj.get("play_addr") or {}).get("url_list")) or []
    url = _pick_first_url(play_urls)
    if url:
        return url
    bit_rate = video_obj.get("bit_rate")
    if isinstance(bit_rate, list):
        for br in bit_rate:
            if isinstance(br, dict):
                u = _pick_first_url(((br.get("play_addr") or {}).get("url_list")) or [])
                if u:
                    return u
    return _pick_first_url(((video_obj.get("download_addr") or {}).get("url_list")) or [])


def _extract_comment_attachments(c: Any) -> List[Dict[str, Any]]:
    """提取抖音评论对象中的表情包（sticker）与配图/实况图（image_list）。"""
    if not isinstance(c, dict):
        return []
    attachments: List[Dict[str, Any]] = []
    sticker = c.get("sticker")
    if isinstance(sticker, dict):
        # 优先取动图地址保留动态表情包，其次静图/缩略图
        url = _pick_first_url(
            (sticker.get("animate_url") or {}).get("url_list")
            or (sticker.get("static_url") or {}).get("url_list")
            or (sticker.get("thumbnail_url") or {}).get("url_list")
        )
        label = str(sticker.get("display_name") or sticker.get("name") or "").strip() or None
        if url:
            # 评论表情包不带 IM stickerMeta，入库后走文件上传方式即可跨场景发送
            attachments.append({"kind": "emoji", "url": url, "label": label})
    image_list = c.get("image_list")
    if isinstance(image_list, list):
        for img in image_list[:4]:
            if not isinstance(img, dict):
                continue
            url = _pick_first_url(
                (img.get("origin_url") or {}).get("url_list")
                or (img.get("medium_url") or {}).get("url_list")
                or (img.get("crop_url") or {}).get("url_list")
                or (img.get("download_url") or {}).get("url_list")
                or (img.get("thumb_url") or {}).get("url_list")
            )
            live_video_url = (
                _extract_video_play_url((img.get("live_photo") or {}).get("video"))
                or _extract_video_play_url(img.get("live_photo_video"))
                or _extract_video_play_url(img.get("video"))
            )
            if url:
                att: Dict[str, Any] = {"kind": "image", "url": url}
                if live_video_url:
                    att["isLivePhoto"] = True
                    att["liveVideoUrl"] = live_video_url
                attachments.append(att)
    return attachments


def _fallback_attachment_text(attachments: List[Dict[str, Any]]) -> Optional[str]:
    if not attachments:
        return None
    first = attachments[0]
    if first.get("kind") == "emoji":
        label = str(first.get("label") or "").strip()
        return f"[表情:{label}]" if label else "[表情]"
    if first.get("kind") == "image":
        return "[图片]"
    return None


def _is_mutual_friend_user(user: Any) -> bool:
    """抖音用户对象互关判定：follow_status == 2 或 (follow_status >= 1 且 follower_status == 1)。"""
    if not isinstance(user, dict):
        return False
    try:
        fs = int(user.get("follow_status") or 0)
    except Exception:
        fs = 0
    try:
        fls = int(user.get("follower_status") or 0)
    except Exception:
        fls = 0
    return fs == 2 or (fs >= 1 and fls == 1)


def _map_comment_item(c: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    cid = str(c.get("cid") or "").strip()
    if not cid:
        return None
    user = c.get("user") or {}
    mentions = [
        str(t.get("user_id") or t.get("uid") or "").strip()
        for t in (c.get("text_extra") or [])
        if isinstance(t, dict)
    ]
    mentions = [m for m in mentions if m]
    raw_replies = c.get("reply_comment") or []
    replies = []
    replied_authors = []
    if isinstance(raw_replies, list):
        for r in raw_replies:
            if isinstance(r, dict):
                mapped = _map_comment_item(r)
                if mapped:
                    replies.append(mapped)
                    if mapped["authorId"] and mapped["authorId"] not in replied_authors:
                        replied_authors.append(mapped["authorId"])
    attachments = _extract_comment_attachments(c)
    text = str(c.get("text") or "").strip() or (_fallback_attachment_text(attachments) or "")
    digg_raw = c.get("digg_count")
    digg_count = int(digg_raw) if isinstance(digg_raw, (int, float)) else None
    label_text = str(c.get("label_text") or "").strip() or None
    node: Dict[str, Any] = {
        "commentId": cid,
        "authorId": str(user.get("uid") or "").strip(),
        "authorName": user.get("nickname"),
        "text": text,
        "at": int(c["create_time"]) * 1000 if isinstance(c.get("create_time"), (int, float)) else None,
        "replyCount": c.get("reply_comment_total"),
        "diggCount": digg_count,
        "isPinned": bool(c.get("stick_position")),
        "isAuthorDigged": bool(c.get("is_author_digged")),
        "labelText": label_text,
        "isMutualFriend": _is_mutual_friend_user(user),
        "mentionIds": mentions or None,
    }
    if attachments:
        node["attachments"] = attachments
    if replies:
        node["replies"] = replies
    if replied_authors:
        node["repliedAuthorIds"] = replied_authors
    return node


def _parse_schema_ids(schema_url: Any) -> Tuple[Optional[str], Optional[str]]:
    """从抖音通知 schema_url（如 aweme://aweme/detail/<work_id>?cid=<comment_id>）提取 work_id 与 comment_id。"""
    raw = str(schema_url or "").strip()
    if not raw:
        return None, None
    work_id: Optional[str] = None
    comment_id: Optional[str] = None
    m = re.search(r"/(?:detail|video|note)/(\d+)", raw)
    if m:
        work_id = m.group(1)
    try:
        qs = parse_qs(urlparse(raw).query)
        for key in ("cid", "comment_id", "reply_cid"):
            vals = qs.get(key)
            if vals:
                v = str(vals[0]).strip()
                if v and v != "0":
                    comment_id = v
                    break
        if not work_id:
            for key in ("aweme_id", "item_id", "group_id"):
                vals = qs.get(key)
                if vals:
                    v = str(vals[0]).strip()
                    if v and v != "0":
                        work_id = v
                        break
    except Exception:
        pass
    return work_id, comment_id


def _map_notices(res: Dict[str, Any], limit: int) -> List[Dict[str, Any]]:
    raw_items: List[Any] = []
    if isinstance(res.get("notice_list"), list):
        raw_items.extend(res["notice_list"])
    elif isinstance(res.get("notice_list_v2"), list):
        raw_items.extend(res["notice_list_v2"])
    if isinstance(res.get("notice_lists"), list):
        for grp in res["notice_lists"]:
            if isinstance(grp, dict) and isinstance(grp.get("notice_list"), list):
                raw_items.extend(grp["notice_list"])

    out: List[Dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        create_time = int(item["create_time"]) * 1000 if isinstance(item.get("create_time"), (int, float)) else None
        at_obj = item.get("at")
        comment_obj = item.get("comment")
        follow_obj = item.get("follow")
        digg_obj = item.get("digg")

        if isinstance(at_obj, dict):
            user = at_obj.get("user_info") or at_obj.get("user") or {}
            aweme = at_obj.get("aweme") or {}
            cmt = at_obj.get("comment") if isinstance(at_obj.get("comment"), dict) else {}
            reply_cmt = at_obj.get("reply_comment") if isinstance(at_obj.get("reply_comment"), dict) else {}
            lvl1_cmt = at_obj.get("level1_comment") if isinstance(at_obj.get("level1_comment"), dict) else {}
            schema_work_id, schema_cid = _parse_schema_ids(at_obj.get("schema_url") or item.get("schema_url"))
            work_id = (
                str(aweme.get("aweme_id") or at_obj.get("aweme_id") or item.get("aweme_id") or schema_work_id or "").strip()
                or None
            )
            work_author_id = str((aweme.get("author") or {}).get("uid") or aweme.get("author_user_id") or "").strip() or None
            comment_id = (
                str(
                    cmt.get("cid")
                    or at_obj.get("cid")
                    or at_obj.get("comment_id")
                    or reply_cmt.get("cid")
                    or schema_cid
                    or ""
                ).strip()
                or None
            )
            parent_id = str(
                cmt.get("reply_id")
                or cmt.get("reply_to_reply_id")
                or lvl1_cmt.get("cid")
                or ""
            ).strip()
            if parent_id == comment_id:
                parent_id = ""
            mention_ids = [
                str(te.get("user_id")).strip()
                for te in (cmt.get("text_extra") or reply_cmt.get("text_extra") or [])
                if isinstance(te, dict) and te.get("user_id")
            ]
            attachments = _extract_comment_attachments(cmt) or _extract_comment_attachments(at_obj)
            text = str(at_obj.get("content") or cmt.get("text") or "").strip() or _fallback_attachment_text(attachments)
            out.append(
                {
                    "kind": "mention",
                    "at": create_time,
                    "actorId": str(user.get("uid") or "").strip() or None,
                    "actorName": user.get("nickname"),
                    "workId": work_id,
                    "workAuthorId": work_author_id,
                    "commentId": comment_id,
                    "parentCommentId": parent_id if parent_id and parent_id != "0" else None,
                    "text": text,
                    "mentionIds": mention_ids or None,
                    "attachments": attachments or None,
                    "isMutualFriend": _is_mutual_friend_user(user),
                    "hasLocator": bool(work_id and comment_id),
                }
            )
            continue

        if isinstance(comment_obj, dict):
            cmt = comment_obj.get("comment") if isinstance(comment_obj.get("comment"), dict) else comment_obj
            user = (cmt or {}).get("user") or {}
            aweme = comment_obj.get("aweme") or {}
            schema_work_id, schema_cid = _parse_schema_ids(comment_obj.get("schema_url") or item.get("schema_url"))
            work_id = str(aweme.get("aweme_id") or (cmt or {}).get("aweme_id") or schema_work_id or "").strip() or None
            work_author_id = str((aweme.get("author") or {}).get("uid") or aweme.get("author_user_id") or "").strip() or None
            comment_id = str((cmt or {}).get("cid") or schema_cid or "").strip() or None
            parent_id = str((cmt or {}).get("reply_id") or (cmt or {}).get("reply_to_reply_id") or "").strip()
            has_parent = bool(parent_id and parent_id != "0")
            # 一级评论（reply_id 为空或 0 且无 reply_comment）标为 work_comment，楼中楼追评标为 comment_reply
            is_reply_to_comment = has_parent or bool(comment_obj.get("reply_comment"))
            mention_ids = [
                str(te.get("user_id")).strip()
                for te in ((cmt or {}).get("text_extra") or [])
                if isinstance(te, dict) and te.get("user_id")
            ]
            attachments = _extract_comment_attachments(cmt) or _extract_comment_attachments(comment_obj)
            text = str((cmt or {}).get("text") or "").strip() or _fallback_attachment_text(attachments)
            out.append(
                {
                    "kind": "comment_reply" if is_reply_to_comment else "work_comment",
                    "at": create_time,
                    "actorId": str(user.get("uid") or "").strip() or None,
                    "actorName": user.get("nickname"),
                    "workId": work_id,
                    "workAuthorId": work_author_id,
                    "commentId": comment_id,
                    "parentCommentId": parent_id if has_parent else None,
                    "text": text,
                    "mentionIds": mention_ids or None,
                    "attachments": attachments or None,
                    "isMutualFriend": _is_mutual_friend_user(user),
                    "hasLocator": bool(work_id and comment_id),
                }
            )
            continue

        if isinstance(follow_obj, dict):
            user = follow_obj.get("from_user") or follow_obj.get("user") or {}
            out.append(
                {
                    "kind": "follow",
                    "at": create_time,
                    "actorId": str(user.get("uid") or "").strip() or None,
                    "actorName": user.get("nickname"),
                    "hasLocator": False,
                }
            )
            continue

        if isinstance(digg_obj, dict):
            users = digg_obj.get("from_user") or []
            user = users[0] if isinstance(users, list) and users else (users if isinstance(users, dict) else {})
            aweme = digg_obj.get("aweme") or {}
            work_id = str(aweme.get("aweme_id") or "").strip() or None
            out.append(
                {
                    "kind": "like",
                    "at": create_time,
                    "actorId": str(user.get("uid") or "").strip() or None,
                    "actorName": user.get("nickname"),
                    "workId": work_id,
                    "hasLocator": bool(work_id),
                }
            )

    return out[: max(1, min(100, limit))]


def _fetch_comments_page(
    auth: Any,
    work_id: str,
    cursor: str = "0",
    count: int = 20,
    insert_ids: Optional[str] = None,
) -> Dict[str, Any]:
    """调用 /aweme/v1/web/comment/list/，支持自定义 count(最多20) 与 insert_ids 置顶定位父评论楼。"""
    from utils import http_client as _req  # type: ignore
    from builder.header import HeaderBuilder, HeaderType  # type: ignore
    from builder.params import Params  # type: ignore
    from dy_apis.douyin_api import DouyinAPI, check_risk_response  # type: ignore

    wid = str(work_id or "").strip()
    m = re.search(r"(\d{8,})", wid)
    if m:
        wid = m.group(1)
    refer = f"https://www.douyin.com/video/{wid}"
    headers = HeaderBuilder().build(HeaderType.GET)
    headers.set_referer(refer)
    headers.with_uifid(auth)
    headers.with_bd_readonly(auth)
    params = Params({})
    params.add_param("device_platform", "webapp")
    params.add_param("aid", "6383")
    params.add_param("channel", "channel_pc_web")
    params.add_param("aweme_id", wid)
    params.add_param("cursor", str(cursor or "0"))
    params.add_param("count", str(max(1, min(20, int(count or 20)))))
    params.add_param("item_type", "0")
    if insert_ids:
        params.add_param("insert_ids", str(insert_ids).strip())
    params.add_param("whale_cut_token", "")
    params.add_param("cut_version", "1")
    params.add_param("rcFT", "")
    params.with_platform(round_trip_time="0")
    params.with_web_id(auth, refer)
    params.with_uifid(auth)
    params.with_verify_fp(auth)
    params.add_param("msToken", auth.msToken)
    params.with_a_bogus()
    resp = _req.get(
        f"{DouyinAPI.douyin_url}/aweme/v1/web/comment/list/",
        headers=headers.get(),
        cookies=auth.cookie,
        params=params.get(),
        verify=False,
        timeout=15,
    )
    check_risk_response(resp)
    return resp.json()


@app.get("/comments")
async def list_comments(
    role: str = Query("owner"),
    workId: str = Query(...),
    cursor: str = Query("0"),
    limit: int = Query(20),
    insertId: Optional[str] = Query(None),
):
    _require_modules()
    auth = _load_or_build_auth(role)
    try:
        res = await asyncio.to_thread(_fetch_comments_page, auth, workId, cursor, max(1, min(20, limit)), insertId)
        raw_list = (res or {}).get("comments") or []
        seen = set()
        items = []
        for c in raw_list:
            if not isinstance(c, dict):
                continue
            mapped = _map_comment_item(c)
            if not mapped or mapped["commentId"] in seen:
                continue
            seen.add(mapped["commentId"])
            items.append(mapped)
            if len(items) >= max(1, min(100, limit)):
                break
        return {
            "ok": True,
            "items": items,
            "cursor": str((res or {}).get("cursor") or ""),
            "hasMore": bool((res or {}).get("has_more")),
        }
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/comments/context")
async def get_comment_context(
    role: str = Query("avatar"),
    workId: str = Query(...),
    commentId: str = Query(...),
):
    """通过 insert_ids 反查某条评论所属的一级父评论（含父评论正文、配图/Live 图与子回复）。"""
    _require_modules()
    auth = _load_or_build_auth(role)
    cid = str(commentId or "").strip()
    if not cid:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_ARG", "error": "commentId 必填"})
    try:
        res = await asyncio.to_thread(_fetch_comments_page, auth, workId, "0", 5, cid)
        raw_list = (res or {}).get("comments") or []
        if not raw_list or not isinstance(raw_list[0], dict):
            return {"ok": True, "parentComment": None, "targetComment": None, "replies": []}
        raw_top = raw_list[0]
        wid = str(workId or "").strip()
        m_wid = re.search(r"(\d{8,})", wid)
        if m_wid:
            wid = m_wid.group(1)
        raw_aweme_id = str(raw_top.get("aweme_id") or "").strip()
        if raw_aweme_id and wid and raw_aweme_id != wid:
            return {"ok": True, "parentComment": None, "targetComment": None, "replies": []}
        top = _map_comment_item(raw_top)
        if not top:
            return {"ok": True, "parentComment": None, "targetComment": None, "replies": []}
        replies = top.get("replies") or []
        if top["commentId"] == cid:
            return {"ok": True, "parentComment": None, "targetComment": top, "replies": replies}
        target_hit = next((r for r in replies if r.get("commentId") == cid), None)
        # 仅当置顶楼的回复列表确实命中 cid 时，才将 top 认定为父评论，避免误把无关热评当父楼
        if target_hit is None:
            return {"ok": True, "parentComment": None, "targetComment": None, "replies": []}
        return {
            "ok": True,
            "parentComment": top,
            "targetComment": target_hit,
            "replies": replies,
        }
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/comments/replies")
async def list_comment_replies(
    role: str = Query("owner"),
    workId: str = Query(...),
    commentId: str = Query(...),
    limit: int = Query(20),
):
    mods = _require_modules()
    auth = _load_or_build_auth(role)
    api = mods["DouyinAPI"]
    try:
        res = await asyncio.to_thread(
            api.get_work_inner_comment,
            auth,
            {"aweme_id": workId, "cid": commentId},
            "0",
            str(max(1, min(50, limit))),
        )
        raw_list = (res or {}).get("comments") or []
        items = [m for c in raw_list if isinstance(c, dict) and (m := _map_comment_item(c))]
        return {"ok": True, "items": items}
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/work")
async def get_work(role: str = Query("owner"), workId: str = Query(...)):
    mods = _require_modules()
    auth = _load_or_build_auth(role)
    api = mods["DouyinAPI"]
    try:
        url = workId if "://" in workId else f"https://www.douyin.com/video/{workId}"
        res = await asyncio.to_thread(api.get_work_info, auth, url)
        detail = (res or {}).get("aweme_detail") or {}
        author = detail.get("author") or {}
        video = detail.get("video") or {}
        raw_images = detail.get("images") or []
        is_image_album = bool(raw_images) or detail.get("aweme_type") == 68

        media: List[Dict[str, Any]] = []
        video_clip_count = 0
        live_photo_count = 0
        static_image_count = 0
        if is_image_album and isinstance(raw_images, list):
            for idx, img in enumerate(raw_images[:100], start=1):
                if not isinstance(img, dict):
                    continue
                img_url = _pick_first_url(img.get("download_url_list") or img.get("url_list"))
                img_video = img.get("video") if isinstance(img.get("video"), dict) else None
                live_video_url = _extract_video_play_url(img_video)
                if img_url or live_video_url:
                    clip_type = img.get("clip_type")
                    has_live_flag = (
                        img.get("live_photo_type") is not None
                        or clip_type == 5
                    )
                    if live_video_url:
                        if has_live_flag:
                            item_kind = "live_photo"
                            live_photo_count += 1
                        else:
                            item_kind = "video_clip"
                            video_clip_count += 1
                    else:
                        item_kind = "image"
                        static_image_count += 1
                    item_ref: Dict[str, Any] = {
                        "kind": "image",
                        "index": idx,
                        "itemKind": item_kind,
                        "url": img_url or live_video_url,
                    }
                    if live_video_url:
                        item_ref["isLivePhoto"] = True
                        item_ref["liveVideoUrl"] = live_video_url
                    if img_video:
                        item_dur_ms = int(img_video.get("duration") or 0)
                        if item_dur_ms > 0:
                            item_ref["durationSeconds"] = round(item_dur_ms / 1000, 1)
                    media.append(item_ref)

        play_urls = ((video.get("play_addr") or {}).get("url_list")) or []
        if not play_urls and isinstance(video.get("bit_rate"), list):
            for br in video["bit_rate"]:
                if isinstance(br, dict):
                    urls = ((br.get("play_addr") or {}).get("url_list")) or []
                    if urls:
                        play_urls = urls
                        break
        first_play = next((u for u in play_urls if isinstance(u, str) and u.startswith(("http://", "https://"))), "")
        dur_ms = int(video.get("duration") or 0)
        is_audio_only = bool(first_play) and (
            is_image_album
            or dur_ms <= 0
            or first_play.lower().split("?")[0].endswith((".mp3", ".m4a", ".aac", ".wav"))
            or "/ies-music/" in first_play
        )
        if first_play:
            media.append({"kind": "audio" if is_audio_only else "video", "url": first_play})
        if not is_image_album:
            cover_url = _pick_first_url((video.get("origin_cover") or {}).get("url_list") or (video.get("cover") or {}).get("url_list"))
            if cover_url:
                media.append({"kind": "image", "url": cover_url})

        return {
            "ok": True,
            "work": {
                "workId": str(detail.get("aweme_id") or workId),
                "title": detail.get("desc"),
                "desc": detail.get("desc"),
                "authorId": str(author.get("uid") or ""),
                "authorName": author.get("nickname"),
                "authorSecUid": str(author.get("sec_uid") or "") or None,
                "durationSeconds": round(dur_ms / 1000) if dur_ms > 0 else None,
                "isImageAlbum": is_image_album,
                "imageCount": len(raw_images) if isinstance(raw_images, list) else 0,
                "videoClipCount": video_clip_count if is_image_album else 0,
                "livePhotoCount": live_photo_count if is_image_album else 0,
                "staticImageCount": static_image_count if is_image_album else 0,
            },
            "media": media,
        }
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


def _extract_sec_uid_from_url(raw_url: str) -> str:
    s = (raw_url or "").strip()
    if not s:
        return ""
    m = re.search(r"douyin\.com/user/([A-Za-z0-9_-]{10,})", s)
    if m:
        return m.group(1)
    m_url = re.search(r"https?://[^\s]+", s)
    if not m_url:
        return ""
    url = m_url.group(0)
    host = (urlparse(url).hostname or "").lower()
    if host not in ("v.douyin.com", "www.douyin.com", "m.douyin.com", "www.iesdouyin.com", "iesdouyin.com"):
        return ""
    try:
        import requests as _req  # type: ignore
        resp = _req.get(
            url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36"},
            allow_redirects=True,
            timeout=8,
        )
        m2 = re.search(r"/user/([A-Za-z0-9_-]{10,})", str(resp.url or ""))
        if m2:
            return m2.group(1)
    except Exception:
        pass
    return ""


def _map_work_summary(w: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    wid = str(w.get("aweme_id") or "").strip()
    if not wid:
        return None
    author = w.get("author") or {}
    stats = w.get("statistics") or {}
    raw_images = w.get("images") or []
    is_album = bool(raw_images) or w.get("aweme_type") == 68
    create_raw = w.get("create_time")
    return {
        "workId": wid,
        "title": str(w.get("desc") or "").strip()[:160] or None,
        "authorId": str(author.get("uid") or "").strip() or None,
        "authorName": author.get("nickname"),
        "authorSecUid": str(author.get("sec_uid") or "").strip() or None,
        "isImageAlbum": is_album,
        "diggCount": int(stats["digg_count"]) if isinstance(stats.get("digg_count"), (int, float)) else None,
        "commentCount": int(stats["comment_count"]) if isinstance(stats.get("comment_count"), (int, float)) else None,
        "createTime": int(create_raw) * 1000 if isinstance(create_raw, (int, float)) else None,
    }


def _resolve_target_sec_uid(
    auth: Any,
    api: Any,
    sec_uid: Optional[str],
    user_url: Optional[str],
    query: Optional[str],
) -> Tuple[str, List[Dict[str, Any]]]:
    candidates: List[Dict[str, Any]] = []
    direct = (sec_uid or "").strip()
    if direct and "://" not in direct:
        return direct, candidates
    from_url = _extract_sec_uid_from_url(user_url or direct)
    if from_url:
        return from_url, candidates
    q = (query or "").strip()
    if not q:
        return "", candidates
    # 若 query 里夹带链接先尝试提取
    from_q_url = _extract_sec_uid_from_url(q)
    if from_q_url:
        return from_q_url, candidates
    res = api.search_user(auth, q, count="5")
    raw_list = (res or {}).get("user_list") or []
    for row in raw_list:
        if not isinstance(row, dict):
            continue
        ui = row.get("user_info") or {}
        s_uid = str(ui.get("sec_uid") or "").strip()
        if not s_uid:
            continue
        candidates.append(
            {
                "uid": str(ui.get("uid") or "").strip(),
                "secUid": s_uid,
                "nickname": ui.get("nickname"),
                "uniqueId": str(ui.get("unique_id") or ui.get("short_id") or "").strip() or None,
                "followerCount": int(ui["follower_count"]) if isinstance(ui.get("follower_count"), (int, float)) else None,
            }
        )
        if len(candidates) >= 3:
            break
    return (candidates[0]["secUid"] if candidates else ""), candidates


@app.get("/user")
async def get_user_profile(
    role: str = Query("avatar"),
    secUid: Optional[str] = Query(None),
    userUrl: Optional[str] = Query(None),
    query: Optional[str] = Query(None),
):
    """只读查询指定抖音用户的主页公开资料（支持 secUid / 主页链接 / 昵称或抖音号搜索）。"""
    mods = _require_modules()
    auth = _load_or_build_auth(role)
    api = mods["DouyinAPI"]
    try:
        target_sec, candidates = await asyncio.to_thread(_resolve_target_sec_uid, auth, api, secUid, userUrl, query)
        if not target_sec:
            return JSONResponse(status_code=404, content={"ok": False, "code": "E_NOT_FOUND", "error": "未找到匹配的抖音用户"})

        # Douyin profile/other 不允许账号自查自己（会返回空响应）；命中自身 sec_uid 时自动切另一角色凭证查询
        query_auth = auth
        with _state_lock:
            self_sec = str((_auth_meta.get(role) or {}).get("sec_uid") or "").strip()
        if self_sec and target_sec == self_sec:
            other_role = "owner" if role == "avatar" else "avatar"
            try:
                query_auth = _load_or_build_auth(other_role)
            except Exception:
                query_auth = auth

        res = await asyncio.to_thread(api.get_user_info, query_auth, f"https://www.douyin.com/user/{target_sec}")
        u = (res or {}).get("user") or {}
        if not u:
            return JSONResponse(status_code=404, content={"ok": False, "code": "E_NOT_FOUND", "error": "未获取到用户主页信息"})
        profile = {
            "uid": str(u.get("uid") or "").strip(),
            "secUid": str(u.get("sec_uid") or target_sec).strip(),
            "nickname": u.get("nickname"),
            "uniqueId": str(u.get("unique_id") or u.get("short_id") or "").strip() or None,
            "signature": str(u.get("signature") or "").strip()[:200] or None,
            "ipLocation": str(u.get("ip_location") or "").strip() or None,
            "followerCount": int(u["follower_count"]) if isinstance(u.get("follower_count"), (int, float)) else None,
            "followingCount": int(u["following_count"]) if isinstance(u.get("following_count"), (int, float)) else None,
            "totalFavorited": int(u["total_favorited"]) if isinstance(u.get("total_favorited"), (int, float)) else None,
            "awemeCount": int(u["aweme_count"]) if isinstance(u.get("aweme_count"), (int, float)) else None,
            "favoritingCount": int(u["favoriting_count"]) if isinstance(u.get("favoriting_count"), (int, float)) else None,
            "showFavoriteList": bool(u.get("show_favorite_list")),
        }
        if candidates:
            profile["candidates"] = candidates
        return {"ok": True, "profile": profile}
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/works")
async def list_user_works(
    role: str = Query("owner"),
    secUid: Optional[str] = Query(None),
    userUrl: Optional[str] = Query(None),
    query: Optional[str] = Query(None),
    cursor: str = Query("0"),
    limit: int = Query(20),
):
    mods = _require_modules()
    auth = _load_or_build_auth(role)
    api = mods["DouyinAPI"]
    try:
        target_sec = ""
        if secUid or userUrl or query:
            target_sec, _ = await asyncio.to_thread(_resolve_target_sec_uid, auth, api, secUid, userUrl, query)
        else:
            with _state_lock:
                target_sec = str((_auth_meta.get(role) or {}).get("sec_uid") or "")
            if not target_sec:
                try:
                    target_sec = str(await asyncio.to_thread(api.get_my_sec_uid, auth) or "")
                except Exception:
                    target_sec = ""
        if not target_sec:
            return {"ok": True, "items": [], "hasMore": False}
        res = await asyncio.to_thread(
            api.get_user_work_info, auth, f"https://www.douyin.com/user/{target_sec}", str(cursor or "0")
        )
        raw_list = (res or {}).get("aweme_list") or []
        items = []
        for w in raw_list:
            if not isinstance(w, dict):
                continue
            mapped = _map_work_summary(w)
            if mapped:
                items.append(mapped)
            if len(items) >= max(1, min(50, limit)):
                break
        return {
            "ok": True,
            "items": items,
            "hasMore": bool((res or {}).get("has_more")),
            "nextCursor": str((res or {}).get("max_cursor") or "") or None,
        }
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/likes")
async def list_self_likes(
    role: str = Query("owner"),
    limit: int = Query(18),
    cursor: str = Query("0"),
    keyword: Optional[str] = Query(None),
):
    """只读查询当前登录账号自己的「喜欢」列表（支持 keyword 在最近 3 页内检索，供主人私信助手使用）。"""
    mods = _require_modules()
    auth = _load_or_build_auth(role)
    api = mods["DouyinAPI"]
    with _state_lock:
        self_sec = str((_auth_meta.get(role) or {}).get("sec_uid") or "").strip()
    if not self_sec:
        try:
            self_sec = str(await asyncio.to_thread(api.get_my_sec_uid, auth) or "").strip()
        except Exception:
            self_sec = ""
    if not self_sec:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_NOT_LOGGED_IN", "error": f"{role} 未登录或缺少 sec_uid"})

    cap = max(1, min(30, limit))
    kw = (keyword or "").strip().lower()
    max_pages = 3 if kw else 1

    def _fetch_likes() -> Dict[str, Any]:
        cur = str(cursor or "0")
        matched: List[Dict[str, Any]] = []
        scanned = 0
        has_more = False
        next_cursor = None
        seen_ids: set = set()
        for _ in range(max_pages):
            res = api.get_user_favorite(auth, self_sec, cur, "20")
            raw_list = (res or {}).get("aweme_list") or []
            has_more = bool((res or {}).get("has_more"))
            next_cursor = str((res or {}).get("max_cursor") or "").strip() or None
            if not isinstance(raw_list, list) or not raw_list:
                break
            for w in raw_list:
                if not isinstance(w, dict):
                    continue
                mapped = _map_work_summary(w)
                if not mapped or mapped["workId"] in seen_ids:
                    continue
                seen_ids.add(mapped["workId"])
                scanned += 1
                if kw:
                    hay = f"{mapped.get('title') or ''} {mapped.get('authorName') or ''}".lower()
                    if kw not in hay:
                        continue
                matched.append(mapped)
                if len(matched) >= cap:
                    break
            if len(matched) >= cap or not has_more or not next_cursor or next_cursor == cur:
                break
            cur = next_cursor
        return {
            "ok": True,
            "items": matched,
            "hasMore": has_more,
            "nextCursor": next_cursor,
            "scanned": scanned,
        }

    try:
        return await asyncio.to_thread(_fetch_likes)
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


_friends_cache: Dict[str, Tuple[float, List[str]]] = {}
_FRIENDS_CACHE_TTL_SEC = 300.0


@app.get("/friends")
async def list_mutual_friends(role: str = Query("avatar"), refresh: bool = Query(False)):
    """获取当前账号的互关好友 UID 列表（5 分钟进程内缓存，供陌生人过滤与跨通道私信权限校验使用）。"""
    now_ts = time.time()
    if not refresh:
        with _state_lock:
            cached = _friends_cache.get(role)
            if cached and (now_ts - cached[0]) < _FRIENDS_CACHE_TTL_SEC:
                return {"ok": True, "uids": list(cached[1]), "total": len(cached[1]), "cachedAt": int(cached[0] * 1000)}

    mods = _require_modules()
    auth = _load_or_build_auth(role)
    api = mods["DouyinAPI"]
    with _state_lock:
        meta = dict(_auth_meta.get(role) or {})
    uid = str(meta.get("uid") or "").strip()
    sec_uid = str(meta.get("sec_uid") or "").strip()
    if not sec_uid:
        try:
            sec_uid = str(await asyncio.to_thread(api.get_my_sec_uid, auth) or "").strip()
        except Exception:
            sec_uid = ""
    if not uid and not sec_uid:
        return {"ok": True, "uids": [], "total": 0, "cachedAt": int(now_ts * 1000)}

    def _fetch_all() -> List[str]:
        mutual_uids: List[str] = []
        seen_uids: set = set()
        max_time = "0"
        seen_cursors: set = set()
        # 最多翻 50 页（每页 40 条 ≈ 2000 关注上限），防止异常关注数导致长耗时或风控
        for _ in range(50):
            res = api.get_user_following_list(auth, uid, sec_uid, max_time=max_time, count="40")
            if not isinstance(res, dict):
                break
            followings = res.get("followings") or []
            if not isinstance(followings, list) or not followings:
                break
            for u in followings:
                if not isinstance(u, dict):
                    continue
                f_uid = str(u.get("uid") or "").strip()
                if not f_uid or f_uid in seen_uids:
                    continue
                if _is_mutual_friend_user(u):
                    seen_uids.add(f_uid)
                    mutual_uids.append(f_uid)
            if int(res.get("has_more") or 0) != 1:
                break
            next_cursor = str(res.get("min_time") or "").strip()
            if not next_cursor or next_cursor == "0" or next_cursor in seen_cursors:
                break
            seen_cursors.add(next_cursor)
            max_time = next_cursor
        return mutual_uids

    try:
        uids = await asyncio.to_thread(_fetch_all)
        with _state_lock:
            _friends_cache[role] = (time.time(), uids)
        return {"ok": True, "uids": uids, "total": len(uids), "cachedAt": int(time.time() * 1000)}
    except Exception as exc:
        with _state_lock:
            cached = _friends_cache.get(role)
            if cached:
                return {"ok": True, "uids": list(cached[1]), "total": len(cached[1]), "stale": True, "error": str(exc)}
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/notices")
async def list_notices(role: str = Query("owner"), limit: int = Query(20)):
    mods = _require_modules()
    auth = _load_or_build_auth(role)
    api = mods["DouyinAPI"]
    try:
        res = await asyncio.to_thread(api.get_notice_list, auth, "0", "0", str(max(1, min(50, limit))), "700")
        items = _map_notices(res or {}, limit)
        return {"ok": True, "items": items}
    except Exception as exc:
        return JSONResponse(status_code=502, content={"code": "E_SPIDER_RISK", "error": str(exc)})


@app.get("/conversations")
async def list_conversations(role: str = Query("avatar"), limit: int = Query(30)):
    _load_or_build_auth(role)
    with _state_lock:
        rows = sorted(_conv_cache.values(), key=lambda s: s.updated_at, reverse=True)[: max(1, min(100, limit))]
        items = [
            {
                "conversationId": s.conversation_id,
                "name": s.name or None,
                "isGroup": s.is_group,
                "lastMessageId": s.last_message_id or None,
                "lastSenderId": s.last_sender_id or None,
            }
            for s in rows
        ]
    return {"ok": True, "items": items}


@app.get("/conversations/messages")
async def read_messages(role: str = Query("avatar"), conversationId: str = Query(...), limit: int = Query(20)):
    _load_or_build_auth(role)
    with _state_lock:
        st = _conv_cache.get(conversationId)
        msgs = list(st.messages)[-max(1, min(60, limit)) :] if st else []
    return {"ok": True, "items": msgs}


# ---------------------------------------------------------------------------
# 写接口（Owner 强制 403 E_OWNER_READONLY）
# ---------------------------------------------------------------------------

def _peer_uid_from_conv_id(conv_id: str, self_uid: str) -> Optional[int]:
    # 私信会话 ID 形如 0:1:<uidA>:<uidB>
    parts = conv_id.split(":")
    if len(parts) == 4 and parts[0] == "0" and parts[1] == "1":
        candidates = [p for p in (parts[2], parts[3]) if p.isdigit() and p != self_uid]
        if candidates:
            return int(candidates[0])
    if conv_id.isdigit() and conv_id != self_uid:
        return int(conv_id)
    return None


_TRUSTED_MEDIA_SUFFIXES = (
    ".douyinpic.com",
    ".douyincdn.com",
    ".douyinvod.com",
    ".douyinstatic.com",
    ".douyin.com",
    ".byteimg.com",
    ".ibytedtos.com",
    ".pstatp.com",
    ".bytecdn.cn",
    ".zjcdn.com",
    ".snssdk.com",
    ".amemv.com",
)


def _is_trusted_media_url(url: str) -> Tuple[bool, str]:
    from urllib.parse import urlparse

    parsed = urlparse(url.strip())
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not host:
        return False, host
    ok = any(host == s.lstrip(".") or host.endswith(s) for s in _TRUSTED_MEDIA_SUFFIXES)
    return ok, host


def _download_trusted_media(url: str, auth: Any, max_bytes: int, timeout: int = 25) -> Tuple[bytes, str]:
    import requests as _req  # type: ignore
    from urllib.parse import urljoin

    current = url.strip()
    cookies = getattr(auth, "cookie", None) or {}
    for _ in range(4):
        trusted, host = _is_trusted_media_url(current)
        if not trusted:
            raise ValueError(f"非抖音官方媒体域名: {host}")
        resp = _req.get(
            current,
            headers={"Referer": "https://www.douyin.com/", "User-Agent": "Mozilla/5.0"},
            cookies=cookies,
            timeout=timeout,
            allow_redirects=False,
            stream=True,
        )
        if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get("location"):
            nxt = urljoin(current, resp.headers["location"])
            resp.close()
            current = nxt
            continue
        if resp.status_code != 200:
            code = resp.status_code
            resp.close()
            raise RuntimeError(f"HTTP {code}")
        chunks: List[bytes] = []
        total = 0
        try:
            for chunk in resp.iter_content(chunk_size=65536):
                if not chunk:
                    continue
                total += len(chunk)
                if total > max_bytes:
                    raise RuntimeError(f"媒体超过 {max_bytes // (1024 * 1024)}MB 上限")
                chunks.append(chunk)
            ct = resp.headers.get("content-type", "")
        finally:
            resp.close()
        return b"".join(chunks), ct
    raise RuntimeError("重定向次数过多")


def _sniff_media_mime(data: bytes) -> str:
    if len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if len(data) >= 3 and data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(data) >= 6 and data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav"
    if len(data) >= 4 and data[:4] == b"OggS":
        return "audio/ogg"
    if len(data) >= 3 and (data[:3] == b"ID3" or (data[0] == 0xFF and (data[1] & 0xE0) == 0xE0)):
        return "audio/mpeg"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    return "application/octet-stream"


@app.get("/media/fetch")
async def fetch_media_bytes(role: str = Query("avatar"), url: str = Query(...), skey: Optional[str] = Query(None)):
    """安全拉取抖音官方 CDN 媒体字节（防 SSRF 白名单域名 + 魔数检测 + 白名单重定向）。"""
    role = _validate_role(role)
    auth = _load_or_build_auth(role)
    trusted, host = _is_trusted_media_url(url)
    if not trusted:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_UNTRUSTED_MEDIA_HOST", "error": f"非抖音官方媒体域名: {host}"})

    try:
        raw, content_type = await asyncio.to_thread(_download_trusted_media, url, auth, 15 * 1024 * 1024, 20)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_UNTRUSTED_MEDIA_HOST", "error": str(exc)})
    except Exception as exc:
        return JSONResponse(status_code=502, content={"ok": False, "code": "E_MEDIA_FETCH_FAILED", "error": str(exc)})

    mime = _sniff_media_mime(raw)
    if mime == "application/octet-stream" and skey:
        return {
            "ok": False,
            "encrypted": True,
            "code": "E_MEDIA_ENCRYPTED",
            "error": "该媒体为抖音 cipher_v2 加密负载，当前协议层暂未解密",
            "bytes": len(raw),
            "contentType": content_type,
        }
    return {
        "ok": True,
        "mediaType": mime,
        "bytes": len(raw),
        "data": base64.b64encode(raw).decode("ascii"),
    }


@app.get("/media/stream")
async def stream_media_bytes(role: str = Query("avatar"), url: str = Query(...)):
    """安全拉取较大视频文件（上限 120MB）供 app 容器内 ffmpeg 抽帧使用，原样返回二进制流。"""
    from fastapi.responses import Response

    role = _validate_role(role)
    auth = _load_or_build_auth(role)
    trusted, host = _is_trusted_media_url(url)
    if not trusted:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_UNTRUSTED_MEDIA_HOST", "error": f"非抖音官方媒体域名: {host}"})

    try:
        raw, content_type = await asyncio.to_thread(_download_trusted_media, url, auth, 120 * 1024 * 1024, 45)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_UNTRUSTED_MEDIA_HOST", "error": str(exc)})
    except Exception as exc:
        return JSONResponse(status_code=502, content={"ok": False, "code": "E_MEDIA_FETCH_FAILED", "error": str(exc)})

    mime = _sniff_media_mime(raw)
    return Response(content=raw, media_type=mime if mime != "application/octet-stream" else (content_type or "application/octet-stream"))


@app.post("/send")
async def send_message(body: Dict[str, Any]):
    role = str(body.get("role") or "").strip().lower()
    if role == "owner":
        return JSONResponse(status_code=403, content={"ok": False, "code": "E_OWNER_READONLY", "error": "Owner 通道强制只读"})
    if role != "avatar":
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_ROLE", "error": f"无效角色: {role}"})

    mods = _require_modules()
    api = mods["DouyinAPI"]
    auth = _load_or_build_auth("avatar")
    target = body.get("target") or {}
    content = str(body.get("content") or "").strip()
    media = body.get("media") if isinstance(body.get("media"), dict) else None
    kind = target.get("kind")
    if not content and not media:
        return JSONResponse(status_code=400, content={"ok": False, "code": "E_EMPTY_CONTENT", "error": "发送内容与媒体均为空"})

    t0 = time.monotonic()
    target_desc = str(target.get("conversationId") or target.get("groupId") or target.get("workId") or "-")
    try:
        if kind == "comment":
            if media:
                return JSONResponse(
                    status_code=501,
                    content={"ok": False, "code": "E_NOT_SUPPORTED", "error": "抖音 Web 评论暂不支持附带图片/文件媒体"},
                )
            work_id = str(target.get("workId") or "").strip()
            reply_id = str(target.get("commentId") or "").strip()
            if not work_id:
                return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_TARGET", "error": "评论缺少 workId"})
            res = await asyncio.to_thread(
                api.publish_comment,
                auth,
                work_id,
                content,
                reply_id,
            )
            cid = str(((res or {}).get("comment") or {}).get("cid") or "")
            if cid or (res or {}).get("status_code") == 0:
                elapsed = time.monotonic() - t0
                if elapsed >= 8.0:
                    _log.info("[/send] slow ok kind=comment target=%s elapsed=%.2fs", target_desc, elapsed)
                return {"ok": True, "status": "confirmed", "messageId": cid or f"spider-{int(time.time()*1000)}"}
            _log.warning("[/send] failed kind=comment target=%s elapsed=%.2fs res=%s", target_desc, time.monotonic() - t0, str(res)[:300])
            return JSONResponse(status_code=502, content={"ok": False, "code": "E_SPIDER_RISK", "error": str(res)})

        if kind in ("dm", "group"):
            conv_id = str(target.get("conversationId") or target.get("groupId") or "").strip()
            user_id = str(target.get("userId") or "").strip()
            with _state_lock:
                st = _conv_cache.get(conv_id) if conv_id else None
                self_uid = str((_auth_meta.get("avatar") or {}).get("uid") or "")
            short_id = st.conversation_short_id if st else 0
            ticket = st.ticket if st else ""

            if (not short_id or not ticket) and kind == "dm":
                peer_uid = int(user_id) if user_id.isdigit() else _peer_uid_from_conv_id(conv_id, self_uid)
                if peer_uid:
                    created_id, created_short, created_ticket = await asyncio.to_thread(
                        api.create_conversation, auth, peer_uid
                    )
                    conv_id = conv_id or str(created_id)
                    short_id = int(created_short)
                    ticket = str(created_ticket or "")
                    with _state_lock:
                        cached = _conv_cache.setdefault(
                            conv_id,
                            _ConvState(
                                conversation_id=conv_id,
                                conversation_short_id=short_id,
                                conversation_type=1,
                                ticket=ticket,
                                is_group=False,
                            ),
                        )
                        cached.conversation_short_id = short_id
                        cached.ticket = ticket

            if not conv_id or not short_id or not ticket:
                return JSONResponse(
                    status_code=501,
                    content={
                        "ok": False,
                        "code": "E_CONVERSATION_CONTEXT_MISSING",
                        "error": f"缺少会话短 ID 或 ticket（kind={kind}, conv={conv_id or '-'}）；群聊发信需等待上游补充群 ticket 或切回浏览器后端",
                    },
                )

            conv_type = 2 if kind == "group" else 1
            ok_sent: Any = True
            if media:
                mkind = str(media.get("kind") or "").strip().lower()
                raw_b64 = str(media.get("base64") or "").strip()
                raw_bytes = base64.b64decode(raw_b64) if raw_b64 else b""
                if mkind == "image":
                    if not raw_bytes:
                        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_MEDIA", "error": "图片发送缺少 base64 数据"})
                    is_gif = bool(media.get("gif")) or str(media.get("mime") or "").lower() == "image/gif"
                    ok_sent = await asyncio.to_thread(api.send_image, auth, conv_id, short_id, ticket, raw_bytes, gif=is_gif, conversation_type=conv_type)
                elif mkind == "sticker":
                    meta = media.get("stickerMeta")
                    if isinstance(meta, dict) and meta:
                        ok_sent = await asyncio.to_thread(api.send_sticker, auth, conv_id, short_id, ticket, meta, conversation_type=conv_type)
                    elif raw_bytes:
                        is_gif = bool(media.get("gif")) or str(media.get("mime") or "").lower() == "image/gif"
                        ok_sent = await asyncio.to_thread(api.send_image, auth, conv_id, short_id, ticket, raw_bytes, gif=is_gif, conversation_type=conv_type)
                    else:
                        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_MEDIA", "error": "表情发送缺少 stickerMeta 或 base64 数据"})
                elif mkind == "video":
                    if not raw_bytes:
                        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_MEDIA", "error": "视频发送缺少 base64 数据"})
                    ok_sent = await asyncio.to_thread(api.send_video, auth, conv_id, short_id, ticket, raw_bytes, conversation_type=conv_type)
                elif mkind == "file":
                    if not raw_bytes:
                        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_MEDIA", "error": "文件发送缺少 base64 数据"})
                    ok_sent = await asyncio.to_thread(api.send_file, auth, conv_id, short_id, ticket, raw_bytes, conversation_type=conv_type)
                elif mkind == "share_aweme":
                    wid = str(media.get("workId") or "").strip()
                    if not wid:
                        return JSONResponse(status_code=400, content={"ok": False, "code": "E_BAD_MEDIA", "error": "分享作品缺少 workId"})
                    info = await asyncio.to_thread(api.get_work_info, auth, f"https://www.douyin.com/video/{wid}")
                    detail = (info or {}).get("aweme_detail") or {}
                    share_payload = {
                        "itemId": wid,
                        "aweme_id": wid,
                        "title": str(detail.get("desc") or ""),
                        "uid": str((detail.get("author") or {}).get("uid") or ""),
                        "sec_uid": str((detail.get("author") or {}).get("sec_uid") or ""),
                        "content_name": str((detail.get("author") or {}).get("nickname") or ""),
                    }
                    ok_sent = await asyncio.to_thread(api.send_share_aweme, auth, conv_id, short_id, ticket, share_payload, conversation_type=conv_type)
                else:
                    return JSONResponse(status_code=501, content={"ok": False, "code": "E_NOT_SUPPORTED", "error": f"暂不支持发送媒体类型: {mkind}"})

                if not _is_im_send_ok(ok_sent):
                    err_code, err_msg = _classify_im_send_error(ok_sent)
                    _log.warning("[/send] media failed kind=%s mkind=%s target=%s code=%s elapsed=%.2fs res=%s", kind, mkind, target_desc, err_code, time.monotonic() - t0, str(ok_sent)[:400])
                    return JSONResponse(status_code=502, content={"ok": False, "code": err_code, "error": f"发送媒体失败: {err_msg}"})

            if content:
                ok_sent = await asyncio.to_thread(
                    api.send_msg,
                    auth,
                    conv_id,
                    short_id,
                    ticket,
                    content,
                    conversation_type=conv_type,
                )
            if _is_im_send_ok(ok_sent):
                elapsed = time.monotonic() - t0
                if elapsed >= 8.0:
                    _log.info("[/send] slow ok kind=%s target=%s elapsed=%.2fs", kind, target_desc, elapsed)
                msg_id = str(ok_sent.get("server_message_id") or "") if isinstance(ok_sent, dict) else ""
                return {"ok": True, "status": "confirmed", "messageId": msg_id or f"spider-im-{int(time.time()*1000)}"}
            err_code, err_msg = _classify_im_send_error(ok_sent)
            _log.warning("[/send] failed kind=%s target=%s code=%s elapsed=%.2fs res=%s", kind, target_desc, err_code, time.monotonic() - t0, str(ok_sent)[:400])
            return JSONResponse(status_code=502, content={"ok": False, "code": err_code, "error": f"私信发送被抖音拒收: {err_msg}"})

        return JSONResponse(
            status_code=501,
            content={"ok": False, "code": "E_NOT_SUPPORTED", "error": f"DouYin_Spider 尚未适配 target.kind={kind}"},
        )
    except Exception as exc:
        msg = str(exc)
        code = (
            "E_CHALLENGE_REQUIRED"
            if any(k in msg for k in ("人机验证", "二次身份验证", "bdturing", "captcha"))
            else ("E_COOKIE_EXPIRED" if any(k in msg for k in ("ticket", "dtrait", "Cookie", "session")) else "E_SPIDER_RISK")
        )
        _log.warning("[/send] exception kind=%s target=%s code=%s elapsed=%.2fs err=%s", kind, target_desc, code, time.monotonic() - t0, msg[:400])
        return JSONResponse(status_code=502, content={"ok": False, "code": code, "error": msg})
