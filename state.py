"""运行时状态（单一事实源）与 WebSocket 连接管理。"""
from __future__ import annotations

import logging
from typing import Optional

from store import store

log = logging.getLogger("party")


class ShowState:
    def __init__(self) -> None:
        self.mode = "slide"
        self.song: dict = {
            "id": None, "file": "", "title": "", "artist": "",
            "status": "stopped", "position": 0.0, "duration": 0.0, "volume": 0.8,
        }
        self.slide: Optional[dict] = None
        self.highlight = -1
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
        return {"seq": self.seq, "mode": self.mode, "song": song,
                "slide": slide}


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
