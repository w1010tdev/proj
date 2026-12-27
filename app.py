"""元旦班会展示系统 — FastAPI 入口。"""
from __future__ import annotations

import asyncio
import base64
import logging
import mimetypes
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import (FastAPI, Form, HTTPException, UploadFile, WebSocket,
                     WebSocketDisconnect)
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import fonts as font_lib
from media_meta import read_audio_metadata_bytes
from state import emit, hub, state
from store import ALLOWED_AUDIO, MEDIA_DIR, MEDIA_ROOT, store

logging.basicConfig(level=logging.INFO,
                    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger("party")

STATIC = Path(__file__).resolve().parent / "static"

# .flac 在部分 Windows 上没有注册表 MIME 映射（会退化成 application/octet-stream），
# 显式登记，保证大屏 <audio> 拿到 audio/flac。
mimetypes.add_type("audio/flac", ".flac")
for _ext, _mime in ((".ttf", "font/ttf"), (".otf", "font/otf"),
                    (".ttc", "font/collection"), (".woff", "font/woff"),
                    (".woff2", "font/woff2")):
    mimetypes.add_type(_mime, _ext)
font_lib.ensure_dir()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    log.info("元旦班会展示系统就绪：/admin（控制台）· /display（大屏）")
    yield
    cancel_timer_task()


app = FastAPI(title="元旦班会展示系统", lifespan=lifespan)


@app.middleware("http")
async def no_cache_static(request, call_next):
    """静态资源不缓存：开发期改 JS/CSS 后刷新即可生效，避免旧代码残留。"""
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


# ---------- 数据模型 ----------
class SlideIn(BaseModel):
    templateId: str
    name: Optional[str] = None
    slots: Optional[dict] = None


class SlidePatch(BaseModel):
    name: Optional[str] = None
    slots: Optional[dict] = None


class LyricTextIn(BaseModel):
    text: str
    ext: Optional[str] = None  # 落盘扩展名（.lrc / .yrc）；留空则沿用现有歌词文件的格式


class LocalFontIn(BaseModel):
    family: str


class PlaylistItemIn(BaseModel):
    id: Optional[str] = None
    type: str
    refId: str


class PlaylistIn(BaseModel):
    items: list[PlaylistItemIn] = Field(default_factory=list)


class PlaylistInsertIn(BaseModel):
    type: str
    refId: str
    position: Optional[int] = None


class PlaylistPageInsertIn(BaseModel):
    templateId: str
    position: Optional[int] = None
    name: Optional[str] = None


class PlaylistOrderIn(BaseModel):
    itemIds: list[str] = Field(default_factory=list)


# ---------- 页面 ----------
@app.get("/")
async def index():
    return RedirectResponse("/admin")


@app.get("/admin")
async def admin_page():
    return FileResponse(STATIC / "admin.html")


@app.get("/display")
async def display_page():
    return FileResponse(STATIC / "display.html")


@app.get("/lyrics")
async def lyrics_page():
    return FileResponse(STATIC / "lyrics.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
app.mount("/media", StaticFiles(directory=MEDIA_ROOT), name="media")


# ---------- REST ----------
@app.get("/api/state")
async def api_state():
    return state.snapshot()


@app.get("/api/player-config")
async def api_player_config():
    return store.player_config


@app.get("/api/fonts")
async def api_fonts():
    """已上传到媒体目录的字体 + 控制台本机可用字体名。"""
    return {"uploaded": font_lib.list_fonts(), "local": font_lib.list_local_fonts()}


@app.post("/api/fonts/upload")
async def api_font_upload(file: UploadFile = Form(...)):
    try:
        return font_lib.register_upload(await file.read(font_lib.MAX_FONT_SIZE + 1), file.filename or "")
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/fonts/local")
async def api_font_local(body: LocalFontIn):
    """把控制台本机字体复制到媒体目录，供大屏通过 @font-face 加载。"""
    try:
        return font_lib.install_local(body.family)
    except (ValueError, OSError) as e:
        raise HTTPException(400, str(e))


@app.delete("/api/fonts/{fid}")
async def api_font_delete(fid: str):
    if not font_lib.delete_font(fid):
        raise HTTPException(404, "字体不存在")
    return {"ok": True}


@app.get("/api/templates")
async def api_templates():
    return store.templates


@app.get("/api/slides")
async def api_slides():
    return store.slides


@app.post("/api/slides")
async def api_create_slide(body: SlideIn):
    try:
        return store.create_slide(body.templateId, name=body.name, slots=body.slots)
    except KeyError:
        raise HTTPException(404, "版式不存在")


@app.put("/api/slides/{sid}")
async def api_update_slide(sid: str, body: SlidePatch):
    s = store.update_slide(sid, name=body.name, slots=body.slots)
    if not s:
        raise HTTPException(404, "幻灯片不存在")
    if body.slots is not None:
        hl = normalize_highlight(s)
        if hl != s.get("highlight"):
            s = store.update_slide(sid, highlight=hl)
    if state.slide and state.slide["id"] == sid and body.slots is not None:
        state.slide["slots"] = body.slots
        if state.highlight != s["highlight"]:
            state.highlight = s["highlight"]
            state.slide["highlight"] = s["highlight"]
        state.bump()
        await emit("update")
    return s


@app.post("/api/slides/{sid}/duplicate")
async def api_duplicate_slide(sid: str):
    s = store.duplicate_slide(sid)
    if not s:
        raise HTTPException(404, "幻灯片不存在")
    return s


@app.delete("/api/slides/{sid}")
async def api_delete_slide(sid: str):
    if not store.delete_slide(sid):
        raise HTTPException(404, "幻灯片不存在")
    # 引用被一并移除：若正上屏则 sync 会退回待命屏，这里只负责广播这次变化
    sync_playlist_runtime()
    state.bump()
    await emit("playlist-config")
    return {"ok": True}


@app.get("/api/songs")
async def api_songs():
    return store.songs


@app.get("/api/songs/{sid}")
async def api_song(sid: str):
    s = store.get_song(sid)
    if not s:
        raise HTTPException(404, "歌曲不存在")
    return s


@app.post("/api/songs/probe")
async def api_probe_audio(file: UploadFile = Form(...)):
    """选歌时预读音频标签（标题/歌手/内嵌封面），不落盘，供表单自动填充。"""
    ext = Path(file.filename or "x.mp3").suffix.lower()
    if ext not in ALLOWED_AUDIO:
        raise HTTPException(400, f"不支持的音频格式 {ext}")
    meta = read_audio_metadata_bytes(await file.read(64 * 1024 * 1024), ext)
    cover = None
    if meta["cover"]:
        cov_ext, blob = meta["cover"]
        mime = {".jpg": "image/jpeg", ".png": "image/png",
                ".webp": "image/webp", ".gif": "image/gif"}.get(cov_ext, "image/jpeg")
        cover = f"data:{mime};base64,{base64.b64encode(blob).decode('ascii')}"
    return {"title": meta["title"], "artist": meta["artist"],
            "cover": cover, "coverExt": meta["cover"][0] if meta["cover"] else None}


@app.post("/api/songs/upload")
async def api_upload(file: UploadFile, cover: Optional[UploadFile] = Form(None),
                     title: Optional[str] = Form(None), artist: Optional[str] = Form(None),
                     lyric: Optional[UploadFile] = Form(None)):
    try:
        return await store.add_song(file, cover=cover, title=title, artist=artist,
                                    lyric=lyric)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/songs/{sid}/lyrics")
async def api_upload_lyrics(sid: str, lyric: UploadFile = Form(...)):
    try:
        s = store.update_song_lyrics(sid, lyric)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not s:
        raise HTTPException(404, "歌曲不存在")
    await notify_lyrics_changed(sid)
    return s


@app.put("/api/songs/{sid}/lyrics")
async def api_set_lyrics_text(sid: str, body: LyricTextIn):
    """歌词翻译工作台：直接写文本（UTF-8），不必走文件上传。"""
    try:
        s = store.set_song_lyrics_text(sid, body.text, ext=body.ext)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not s:
        raise HTTPException(404, "歌曲不存在")
    await notify_lyrics_changed(sid)
    return s


@app.delete("/api/songs/{sid}/lyrics")
async def api_clear_lyrics(sid: str):
    if not store.clear_song_lyrics(sid):
        raise HTTPException(404, "歌曲不存在")
    await notify_lyrics_changed(sid)
    return {"ok": True}


@app.delete("/api/songs/{sid}")
async def api_delete_song(sid: str):
    if not store.delete_song(sid):
        raise HTTPException(404, "歌曲不存在")
    # 引用被一并移除；若这首正占着槽位，sync 会清槽（文件已删除，不能留着播）
    sync_playlist_runtime()
    state.bump()
    await emit("playlist-config")
    return {"ok": True}


@app.get("/api/playlist")
async def api_playlist():
    return store.get_playlist()


@app.put("/api/playlist")
async def api_update_playlist(body: PlaylistIn):
    try:
        result = store.set_playlist(
            [item.model_dump() for item in body.items],
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    sync_playlist_runtime()
    state.bump()
    await emit("playlist-config")
    return result


@app.post("/api/playlist/items")
async def api_insert_playlist_item(body: PlaylistInsertIn):
    try:
        result = store.insert_playlist_item(
            body.type, body.refId, position=body.position,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    state.bump()
    await emit("playlist-config")
    return result


@app.post("/api/playlist/pages")
async def api_insert_playlist_page(body: PlaylistPageInsertIn):
    try:
        result = store.insert_slide_page(
            body.templateId, position=body.position,
            name=body.name,
        )
    except KeyError:
        raise HTTPException(404, "版式不存在")
    except ValueError as e:
        raise HTTPException(400, str(e))
    state.bump()
    await emit("playlist-config")
    return result


@app.delete("/api/playlist/items/{item_id}")
async def api_delete_playlist_item(item_id: str):
    try:
        result = store.delete_playlist_item(item_id)
    except KeyError:
        raise HTTPException(404, "播放列表条目不存在")
    sync_playlist_runtime()
    state.bump()
    await emit("playlist-config")
    return result


@app.put("/api/playlist/order")
async def api_reorder_playlist(body: PlaylistOrderIn):
    try:
        result = store.reorder_playlist(body.itemIds)
    except ValueError as e:
        raise HTTPException(400, str(e))
    sync_playlist_runtime()
    state.bump()
    await emit("playlist-config")
    return result


# ---------- WebSocket ----------
timer_task: Optional[asyncio.Task] = None


async def notify_lyrics_changed(sid: str) -> None:
    """歌词文件变了：正在播这首歌的大屏要立刻重排（reason=lyrics）。"""
    if state.song["id"] == sid:
        state.bump()
        await emit("lyrics")


def clear_song_slot() -> None:
    state.song = {"id": None, "file": "", "title": "", "artist": "",
                  "status": "stopped", "position": 0.0, "duration": 0.0,
                  "volume": state.song["volume"]}


def normalize_highlight(slide: dict) -> int:
    """该页合法的持久化高亮。节目列表被删短后越界的下标要收回 -1。"""
    rows = (slide.get("slots") or {}).get("programs") or []
    if slide.get("templateId") != "program" or not rows:
        return -1
    hl = slide.get("highlight", -1)
    if not isinstance(hl, int) or hl < 0:
        return -1
    return min(hl, len(rows) - 1)


def activate_slide(slide: dict) -> None:
    """切换到某张幻灯片。画面与音频解耦：切页从不打断正在播放的背景音乐。"""
    state.slide = dict(slide)
    state.highlight = slide.get("highlight", -1)
    state.mode = "slide"
    state.bump()


def cancel_timer_task() -> None:
    global timer_task
    if timer_task and not timer_task.done():
        timer_task.cancel()
    timer_task = None


async def finish_timer() -> None:
    try:
        while state.timer["status"] == "running" and state.timer["endsAt"]:
            remaining = (state.timer["endsAt"] - time.time() * 1000) / 1000
            if remaining <= 0:
                state.timer.update(status="ended", remaining=0, endsAt=None)
                state.bump()
                await emit("timer")
                return
            await asyncio.sleep(remaining)
    except asyncio.CancelledError:
        pass


def start_timer_task() -> None:
    global timer_task
    cancel_timer_task()
    timer_task = asyncio.create_task(finish_timer())


def clear_playlist_runtime() -> None:
    state.playlist["activeId"] = None


def find_playlist_item(item_id: Optional[str]) -> Optional[dict]:
    return next(
        (item for item in store.get_playlist()["items"] if item["id"] == item_id),
        None,
    )


def activate_playlist_item(item: dict) -> bool:
    if item["type"] == "slide":
        slide = store.get_slide(item["refId"])
        if not slide:
            return False
        # 幻灯片与音频解耦：切页不会打断正在播放的背景音乐。
        activate_slide(slide)
    else:
        song = store.get_song(item["refId"])
        if not song:
            return False
        state.mode = "song"
        state.slide = None
        state.highlight = -1
        state.song.update(id=song["id"], file=song["file"], title=song["title"],
                          artist=song["artist"],
                          status="loaded",
                          position=0.0,
                          duration=0.0)
        state.bump()
    state.playlist["activeId"] = item["id"]
    return True


async def advance_playlist(step: int) -> None:
    """按导播列表顺序手动推进；首尾相接（手动导播，不需要「播完即停」语义）。"""
    data = store.get_playlist()
    items = data["items"]
    if not items:
        return
    active_id = state.playlist["activeId"]
    idx = next((i for i, item in enumerate(items) if item["id"] == active_id), -1)
    if idx < 0:
        idx = 0 if step > 0 else len(items) - 1
    else:
        idx = (idx + step) % len(items)
    item = items[idx]
    if not activate_playlist_item(item):
        return
    await emit("playlist")


def sync_playlist_runtime() -> None:
    """播放列表/曲库结构变更后校正运行时。

    两件事：
    1. 槽位里的歌若已从曲库删除（文件也没了），必须清槽，否则大屏去加载不存在的文件；
    2. 上屏条目消失时退回待命屏。画面与音频解耦：退回待命等同 stage.standby，
       只把音乐压成 paused、保留槽位（可以再按播放继续），不静默抹掉正在播的音乐。
    """
    if state.song["id"] and not store.get_song(state.song["id"]):
        clear_song_slot()
    if state.playlist["activeId"] is None:
        return
    data = store.get_playlist()
    if any(item["id"] == state.playlist["activeId"] for item in data["items"]):
        return
    clear_playlist_runtime()
    state.mode = "idle"
    state.slide = None
    state.highlight = -1
    if state.song["status"] == "playing":
        state.song["status"] = "paused"


async def handle(msg: dict) -> None:
    t = msg.get("type")

    if t == "song.play":
        if not state.song["id"]:
            return
        if state.song["status"] in ("stopped", "loaded"):
            state.song["position"] = 0.0  # 未播放过的槽位从头起播；暂停后继续则保留进度
        state.song["status"] = "playing"
        state.bump()
        await emit("play")

    elif t == "song.pause":
        if state.song["id"] and state.song["status"] == "playing":
            state.song["status"] = "paused"
            state.bump()
            await emit("pause")

    elif t == "song.seek":
        if state.song["id"]:
            state.song["position"] = max(0.0, float(msg.get("t", 0.0)))
            state.bump()
            await emit("seek")

    elif t == "song.volume":
        v = max(0.0, min(1.0, float(msg.get("v", state.song["volume"]))))
        state.song["volume"] = v
        state.bump()
        await emit("volume")

    elif t == "song.lyricsOffset":
        sid = msg.get("songId") or state.song["id"]
        if not sid:
            return
        try:
            offset = float(msg.get("offset", 0.0))
        except (TypeError, ValueError):
            return
        if not store.set_song_lyrics_offset(sid, offset):
            return
        # 只改歌词时间轴：不动音频、不重拉歌词文件；大屏立刻按新偏移重算焦点和扫色
        if state.song["id"] == sid:
            state.bump()
            await emit("lyrics-offset")

    elif t == "slide.update":
        slide = store.get_slide(msg.get("slideId") or "")
        if not slide:
            return
        name = msg.get("name")
        slots = msg.get("slots")
        if isinstance(name, str):
            slide["name"] = name
        if isinstance(slots, dict):
            slide["slots"] = slots
        # 节目列表被删短时，顺手把越界的高亮收回，避免磁盘上留一个指着空行的下标。
        slide["highlight"] = normalize_highlight(slide)
        store.update_slide(slide["id"], name=slide.get("name"),
                           slots=slide.get("slots"), highlight=slide["highlight"])
        if state.slide and state.slide["id"] == slide["id"]:
            if isinstance(name, str):
                state.slide["name"] = slide["name"]
            if isinstance(slots, dict):
                state.slide["slots"] = slots
            if state.highlight != slide["highlight"]:
                state.highlight = slide["highlight"]
                state.slide["highlight"] = slide["highlight"]
            state.bump()
            await emit("update")

    elif t == "slide.highlight":
        # 高亮是幻灯片自身的属性（和标题、节目列表同级）：未上屏也能随时改并写盘，
        # 只有该页此刻真的在屏上时才动运行时状态并广播。
        sid = msg.get("slideId") or (state.slide["id"] if state.slide else None)
        slide = store.get_slide(sid) if isinstance(sid, str) else None
        if not slide or slide.get("templateId") != "program":
            return
        idx = msg.get("index", -1)
        rows = (slide.get("slots") or {}).get("programs") or []
        if not isinstance(idx, int) or idx < 0 or not rows:
            highlight = -1
        else:
            highlight = min(idx, len(rows) - 1)
        store.update_slide(sid, highlight=highlight)
        if state.slide and state.slide["id"] == sid:
            state.highlight = highlight
            state.slide["highlight"] = highlight
            state.bump()
            await emit("highlight")

    elif t == "stage.prev" or t == "stage.next":
        step = -1 if t == "stage.prev" else 1
        if store.get_playlist()["items"]:
            await advance_playlist(step)

    elif t == "stage.standby":
        state.mode = "idle"
        state.slide = None
        state.highlight = -1
        if state.song["status"] == "playing":
            state.song["status"] = "paused"
        state.bump()
        await emit("standby")

    elif t == "playlist.activate":
        item = find_playlist_item(msg.get("itemId"))
        if not item:
            return
        if activate_playlist_item(item):
            await emit("playlist")

    elif t == "timer.set":
        duration = max(1.0, min(86400.0, float(msg.get("duration", 300.0))))
        cancel_timer_task()
        state.timer = {"status": "idle", "duration": duration,
                       "remaining": duration, "endsAt": None}
        state.bump()
        await emit("timer")

    elif t == "timer.start":
        requested = msg.get("duration")
        if isinstance(requested, (int, float)) and requested > 0:
            duration = max(1.0, min(86400.0, float(requested)))
            state.timer["duration"] = duration
            remaining = duration
        elif state.timer["status"] == "paused" and state.timer["remaining"] > 0:
            remaining = state.timer["remaining"]
        else:
            remaining = state.timer["duration"] or 300.0
        now_ms = state.snapshot()["timer"]["now"]
        state.timer.update(status="running", remaining=remaining,
                           endsAt=now_ms + remaining * 1000)
        state.bump()
        start_timer_task()
        await emit("timer")

    elif t == "timer.pause":
        if state.timer["status"] != "running":
            return
        cancel_timer_task()
        remaining = state.snapshot()["timer"]["remaining"]
        state.timer.update(status="paused", remaining=remaining, endsAt=None)
        state.bump()
        await emit("timer")

    elif t == "timer.reset":
        cancel_timer_task()
        state.timer.update(status="idle", remaining=state.timer["duration"], endsAt=None)
        state.bump()
        await emit("timer")

    elif t == "song.progress":
        # 回传必须属于当前槽位的歌：切歌后的迟到进度直接丢弃
        song_id = msg.get("id")
        if song_id is not None and song_id != state.song["id"]:
            return
        ended = bool(msg.get("ended"))
        if ended:
            # 结束事件是一次性的，被 seq 守卫丢掉后台会永远停在「播放中」。
            # 改用语义守卫：只有服务端仍认为在播时才接受，重新装填后的迟到结束直接忽略。
            if state.song["status"] != "playing":
                return
            state.song["status"] = "stopped"
            state.bump()
            await emit("ended")
            return
        if msg.get("seq", -1) < state.seq:
            return  # 过期回传，丢弃
        d = float(msg.get("duration", 0.0))
        if d <= 0 and state.song["duration"] > 0:
            return  # 该 display 尚未就绪（无时长），回传不可信，避免把总长/进度打回 0
        state.song["position"] = max(0.0, float(msg.get("position", 0.0)))
        if d > 0:
            state.song["duration"] = d
        await emit("progress", roles=("admin",))  # 仅 admin，避免回弹 display

    elif t == "song.error":
        song_id = msg.get("id")
        if not state.song["id"] or (song_id is not None and song_id != state.song["id"]):
            return
        state.song["status"] = "stopped"
        state.bump()
        await emit("error")

    elif t == "player.config":
        patch = msg.get("config")
        if not isinstance(patch, dict):
            return
        store.update_player_config(patch)
        state.bump()
        await emit("player-config")


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    cid = hub.add(ws, "display")
    try:
        while True:
            msg = await ws.receive_json()
            if msg.get("type") == "hello":
                hub.conns[cid]["role"] = "admin" if msg.get("role") == "admin" else "display"
                await ws.send_json({"type": "state", "reason": "restore",
                                    "state": state.snapshot()})
            else:
                await handle(msg)
    except WebSocketDisconnect:
        hub.remove(cid)
    except Exception:
        log.exception("WS 连接异常")
        hub.remove(cid)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host="0.0.0.0", port=8000)
