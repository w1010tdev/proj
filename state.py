"""运行时状态（单一事实源）与 WebSocket 连接管理。"""
from __future__ import annotations

import logging
import time
from typing import Optional

from store import store

log = logging.getLogger("party")


class ShowState:
    def __init__(self) -> None:
        self.mode = "idle"
        self.song: dict = {
            "id": None, "file": "", "title": "", "artist": "",
            "status": "stopped", "position": 0.0, "duration": 0.0, "volume": 0.8,
        }
        self.slide: Optional[dict] = None
        self.highlight = -1
        self.blackout = False
        self.timer: dict = {
            "status": "idle", "duration": 0, "remaining": 0,
            "endsAt": None,
        }
        self.lottery: dict = {"status": "idle", "pool": [], "winner": None}
        self.playlist: dict = {
            "activeId": None, "running": False,
            "auto": store.get_playlist()["auto"],
            "breakaway": None,
            "advanceAt": None,
        }
        self.seq = 0

    def bump(self) -> int:
        self.seq += 1
        return self.seq

    def snapshot(self) -> dict:
        song = dict(self.song)
        if song["id"]:
            s = store.get_song(song["id"])
            if s:
                song["file"] = s["file"]
                song["title"] = s["title"]
                song["artist"] = s["artist"]
        slide = None
        if self.slide:
            slide = {"id": self.slide["id"], "name": self.slide["name"],
                     "templateId": self.slide["templateId"], "slots": self.slide["slots"],
                     "highlight": self.highlight}
        now_ms = int(time.time() * 1000)
        timer = dict(self.timer)
        if timer["status"] == "running" and timer["endsAt"]:
            timer["remaining"] = max(0.0, (timer["endsAt"] - now_ms) / 1000)
        timer["now"] = now_ms
        lottery = dict(self.lottery)
        lottery["pool"] = list(self.lottery["pool"])
        playlist_data = store.get_playlist()
        active_id = self.playlist["activeId"]
        active_index = next(
            (i for i, item in enumerate(playlist_data["items"]) if item["id"] == active_id),
            -1,
        )
        breakaway = None
        if self.playlist.get("breakaway"):
            breakaway = dict(self.playlist["breakaway"])
            breakaway.pop("songBefore", None)  # 仅供服务端恢复歌曲进度
        playlist = {
            "activeId": active_id if active_index >= 0 else None,
            "index": active_index,
            "total": len(playlist_data["items"]),
            "auto": playlist_data["auto"],
            "running": bool(self.playlist["running"] and active_index >= 0),
            "breakaway": breakaway,
            "slideRemaining": None,
        }
        if self.playlist.get("advanceAt"):
            playlist["slideRemaining"] = max(
                0.0, (self.playlist["advanceAt"] - now_ms) / 1000,
            )
        return {"seq": self.seq, "mode": self.mode, "song": song,
                "slide": slide, "blackout": self.blackout,
                "timer": timer, "lottery": lottery, "playlist": playlist}


class Hub:
    """WS 连接管理：role 标记（admin / display）+ 定向广播。"""

    def __init__(self) -> None:
        self.conns: dict[int, dict] = {}

    def add(self, ws, role: str) -> int:
        cid = id(ws)
        self.conns[cid] = {"ws": ws, "role": role}
        return cid

    def remove(self, cid: int) -> None:
        self.conns.pop(cid, None)

    async def broadcast(self, msg: dict, roles=("admin", "display")) -> None:
        for c in list(self.conns.values()):
            if c["role"] in roles:
                try:
                    await c["ws"].send_json(msg)
                except Exception:
                    self.conns.pop(id(c["ws"]), None)


state = ShowState()
hub = Hub()


async def emit(reason: str, roles=("admin", "display")) -> None:
    """广播全量状态快照。"""
    await hub.broadcast({"type": "state", "reason": reason, "state": state.snapshot()},
                        roles=roles)
