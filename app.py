"""元旦班会展示系统 — FastAPI 入口。"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Optional

from fastapi import (FastAPI, Form, HTTPException, UploadFile, WebSocket,
                     WebSocketDisconnect)
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from state import emit, hub, state
from store import MEDIA_DIR, MEDIA_ROOT, store

logging.basicConfig(level=logging.INFO,
                    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger("party")

STATIC = Path(__file__).resolve().parent / "static"

app = FastAPI(title="元旦班会展示系统")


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


app.mount("/static", StaticFiles(directory=STATIC), name="static")
app.mount("/media", StaticFiles(directory=MEDIA_ROOT), name="media")


# ---------- REST ----------
@app.get("/api/state")
async def api_state():
    return state.snapshot()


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
    if state.slide and state.slide["id"] == sid and body.slots is not None:
        state.slide["slots"] = body.slots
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
    if state.slide and state.slide["id"] == sid:
        state.slide = None
        state.highlight = -1
        state.bump()
        await emit("apply")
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
    return s


@app.delete("/api/songs/{sid}/lyrics")
async def api_clear_lyrics(sid: str):
    if not store.clear_song_lyrics(sid):
        raise HTTPException(404, "歌曲不存在")
    return {"ok": True}


@app.delete("/api/songs/{sid}")
async def api_delete_song(sid: str):
    if not store.delete_song(sid):
        raise HTTPException(404, "歌曲不存在")
    if state.song["id"] == sid:
        state.song = {"id": None, "file": "", "title": "", "artist": "",
                      "status": "stopped", "position": 0.0, "duration": 0.0,
                      "volume": state.song["volume"]}
        state.bump()
        await emit("select")
    return {"ok": True}


# ---------- WebSocket ----------
async def handle(msg: dict) -> None:
    t = msg.get("type")

    if t == "song.select":
        song = store.get_song(msg.get("id") or "")
        if not song:
            return
        state.mode = "song"
        state.song.update(id=song["id"], file=song["file"], title=song["title"],
                          artist=song["artist"], status="loaded", position=0.0, duration=0.0)
        state.bump()
        await emit("select")

    elif t == "song.play":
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

    elif t == "slide.apply":
        slide = store.get_slide(msg.get("slideId") or "")
        if not slide:
            return
        state.slide = dict(slide)
        state.highlight = slide.get("highlight", -1)  # 切回时恢复该幻灯片持久化的高亮
        state.mode = "slide"
        # 上屏幻灯片：歌曲退出槽位（大屏已切到幻灯片，音乐不再占位）
        if state.song["id"]:
            state.song = {"id": None, "file": "", "title": "", "artist": "",
                          "status": "stopped", "position": 0.0, "duration": 0.0,
                          "volume": state.song["volume"]}
        state.bump()
        await emit("apply")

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
        store.update_slide(slide["id"], name=slide.get("name"), slots=slide.get("slots"))
        if state.slide and state.slide["id"] == slide["id"]:
            if isinstance(name, str):
                state.slide["name"] = slide["name"]
            if isinstance(slots, dict):
                state.slide["slots"] = slots
            state.bump()
            await emit("update")

    elif t == "slide.highlight":
        if not (state.slide and state.slide["templateId"] == "program"):
            return
        idx = msg.get("index", -1)
        rows = (state.slide.get("slots") or {}).get("programs") or []
        if not isinstance(idx, int) or idx < 0 or not rows:
            state.highlight = -1
        else:
            state.highlight = min(idx, len(rows) - 1)
        # 高亮持久化：写回幻灯片数据（切走再切回仍保留）
        store.update_slide(state.slide["id"], highlight=state.highlight)
        state.bump()
        await emit("highlight")

    elif t == "song.progress":
        if msg.get("seq", -1) < state.seq:
            return  # 过期回传，丢弃
        d = float(msg.get("duration", 0.0))
        if d <= 0 and state.song["duration"] > 0:
            return  # 该 display 尚未就绪（无时长），回传不可信，避免把总长/进度打回 0
        state.song["position"] = max(0.0, float(msg.get("position", 0.0)))
        state.song["duration"] = d
        if msg.get("ended"):
            state.song["status"] = "stopped"
            state.bump()
            await emit("ended")
        else:
            await emit("progress", roles=("admin",))  # 仅 admin，避免回弹 display

    elif t == "song.error":
        state.song["status"] = "stopped"
        state.bump()
        await emit("error")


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


@app.on_event("startup")
async def startup():
    log.info("元旦班会展示系统就绪： http://127.0.0.1:8000/admin")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host="0.0.0.0", port=8000)
