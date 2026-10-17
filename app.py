"""元旦班会展示系统 — FastAPI 入口。"""
from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path
from typing import Optional

from fastapi import (FastAPI, Form, HTTPException, UploadFile, WebSocket,
                     WebSocketDisconnect)
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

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


class LotteryIn(BaseModel):
    participants: list[str] = Field(default_factory=list)


class PlaylistItemIn(BaseModel):
    id: Optional[str] = None
    type: str
    refId: str
    duration: Optional[float] = None


class PlaylistIn(BaseModel):
    items: list[PlaylistItemIn] = Field(default_factory=list)
    auto: Optional[bool] = None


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
    sync_playlist_runtime()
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
    sync_playlist_runtime()
    if state.song["id"] == sid:
        state.song = {"id": None, "file": "", "title": "", "artist": "",
                      "status": "stopped", "position": 0.0, "duration": 0.0,
                      "volume": state.song["volume"]}
        state.bump()
        await emit("select")
    return {"ok": True}


@app.get("/api/lottery")
async def api_lottery():
    return store.get_lottery()


@app.put("/api/lottery")
async def api_update_lottery(body: LotteryIn):
    return store.set_lottery_participants(body.participants)


@app.post("/api/lottery/reset")
async def api_reset_lottery():
    return store.reset_lottery_draws()


@app.get("/api/playlist")
async def api_playlist():
    return store.get_playlist()


@app.put("/api/playlist")
async def api_update_playlist(body: PlaylistIn):
    try:
        result = store.set_playlist(
            [item.model_dump() for item in body.items],
            auto=body.auto,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    sync_playlist_runtime()
    state.bump()
    await emit("playlist-config")
    return result


# ---------- WebSocket ----------
timer_task: Optional[asyncio.Task] = None
playlist_task: Optional[asyncio.Task] = None


def clear_song_slot() -> None:
    state.song = {"id": None, "file": "", "title": "", "artist": "",
                  "status": "stopped", "position": 0.0, "duration": 0.0,
                  "volume": state.song["volume"]}


def stop_lottery() -> None:
    state.lottery = {"status": "idle", "pool": [], "winner": None}


def activate_slide(slide: dict) -> None:
    state.slide = dict(slide)
    state.highlight = slide.get("highlight", -1)
    state.mode = "slide"
    stop_lottery()
    clear_song_slot()
    state.bump()


def move_slide(step: int) -> Optional[dict]:
    slides = store.slides
    if not slides:
        return None
    current_id = state.slide.get("id") if state.mode == "slide" and state.slide else None
    idx = next((i for i, s in enumerate(slides) if s["id"] == current_id), None)
    if idx is None:
        idx = 0 if step > 0 else len(slides) - 1
    else:
        idx = (idx + step) % len(slides)
    return slides[idx]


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


def cancel_playlist_task() -> None:
    global playlist_task
    if playlist_task and not playlist_task.done():
        playlist_task.cancel()
    playlist_task = None


def clear_playlist_runtime() -> None:
    cancel_playlist_task()
    state.playlist["activeId"] = None
    state.playlist["running"] = False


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
        activate_slide(slide)
    else:
        song = store.get_song(item["refId"])
        if not song:
            return False
        state.mode = "song"
        state.slide = None
        state.highlight = -1
        stop_lottery()
        state.song.update(id=song["id"], file=song["file"], title=song["title"],
                          artist=song["artist"], status="playing", position=0.0,
                          duration=0.0)
        state.bump()
    state.playlist["activeId"] = item["id"]
    state.playlist["running"] = True
    return True


async def playlist_wait(item_id: str, seconds: float) -> None:
    try:
        await asyncio.sleep(seconds)
        if (state.playlist["activeId"] == item_id
                and state.playlist["running"]
                and store.get_playlist()["auto"]):
            await advance_playlist(1, wrap=False)
    except asyncio.CancelledError:
        pass


def schedule_playlist_item(item: dict) -> None:
    global playlist_task
    cancel_playlist_task()
    if not store.get_playlist()["auto"] or item["type"] != "slide":
        return
    playlist_task = asyncio.create_task(playlist_wait(item["id"], item["duration"]))


async def advance_playlist(step: int, wrap: bool = True) -> None:
    data = store.get_playlist()
    items = data["items"]
    if not items:
        return
    active_id = state.playlist["activeId"]
    idx = next((i for i, item in enumerate(items) if item["id"] == active_id), -1)
    if idx < 0:
        idx = 0 if step > 0 else len(items) - 1
    else:
        idx += step
        if idx < 0 or idx >= len(items):
            if not wrap:
                clear_playlist_runtime()
                state.bump()
                await emit("playlist-end")
                return
            idx %= len(items)
    item = items[idx]
    if not activate_playlist_item(item):
        return
    await emit("playlist")
    schedule_playlist_item(item)


def sync_playlist_runtime() -> None:
    data = store.get_playlist()
    active = next(
        (item for item in data["items"] if item["id"] == state.playlist["activeId"]),
        None,
    )
    if not active:
        clear_playlist_runtime()
        return
    if data["auto"] and active["type"] == "slide":
        schedule_playlist_item(active)
    else:
        cancel_playlist_task()


async def handle(msg: dict) -> None:
    t = msg.get("type")

    if t == "song.select":
        song = store.get_song(msg.get("id") or "")
        if not song:
            return
        clear_playlist_runtime()
        state.mode = "song"
        stop_lottery()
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
        clear_playlist_runtime()
        activate_slide(slide)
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

    elif t == "stage.prev" or t == "stage.next":
        step = -1 if t == "stage.prev" else 1
        if store.get_playlist()["items"]:
            await advance_playlist(step)
            return
        slide = move_slide(step)
        if not slide:
            return
        activate_slide(slide)
        await emit("apply")

    elif t == "stage.standby":
        clear_playlist_runtime()
        state.mode = "idle"
        state.slide = None
        state.highlight = -1
        stop_lottery()
        clear_song_slot()
        state.bump()
        await emit("standby")

    elif t == "stage.blackout":
        state.blackout = bool(msg.get("on"))
        state.bump()
        await emit("blackout")

    elif t == "lottery.start":
        current = store.get_lottery()
        if not current["remaining"]:
            return
        clear_playlist_runtime()
        state.mode = "lottery"
        state.slide = None
        state.highlight = -1
        state.lottery = {
            "status": "rolling",
            "pool": current["remaining"],
            "winner": None,
        }
        clear_song_slot()
        state.bump()
        await emit("lottery")

    elif t == "lottery.stop":
        if state.mode != "lottery" or state.lottery["status"] != "rolling":
            return
        winner = store.draw_lottery()
        if not winner:
            state.lottery = {"status": "idle", "pool": [], "winner": None}
            state.bump()
            await emit("lottery")
            return
        state.lottery["status"] = "winner"
        state.lottery["winner"] = winner
        state.bump()
        await emit("lottery")

    elif t == "lottery.close":
        if state.mode != "lottery":
            return
        state.mode = "idle"
        state.slide = None
        state.highlight = -1
        stop_lottery()
        state.bump()
        await emit("lottery")

    elif t == "playlist.activate":
        item = find_playlist_item(msg.get("itemId"))
        if not item:
            return
        if activate_playlist_item(item):
            await emit("playlist")
            schedule_playlist_item(item)

    elif t == "playlist.auto":
        on = bool(msg.get("on"))
        data = store.get_playlist()
        store.set_playlist(data["items"], auto=on)
        sync_playlist_runtime()
        state.bump()
        await emit("playlist-config")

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
            active = find_playlist_item(state.playlist["activeId"])
            if active and active["type"] == "song" and store.get_playlist()["auto"]:
                await advance_playlist(1, wrap=False)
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
