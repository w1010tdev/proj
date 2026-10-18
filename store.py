"""数据持久化：版式（内置只读）、幻灯片库、歌曲库。"""
from __future__ import annotations

import json
import logging
import os
import secrets
import uuid
from pathlib import Path
from typing import Optional

from fastapi import UploadFile

log = logging.getLogger("party")

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
MEDIA_ROOT = ROOT / "media"
MEDIA_DIR = MEDIA_ROOT / "songs"
COVER_DIR = MEDIA_ROOT / "covers"
LRC_DIR = MEDIA_ROOT / "lrcs"

ALLOWED_AUDIO = {".mp3", ".m4a", ".aac", ".ogg", ".wav"}
ALLOWED_COVER = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
ALLOWED_LRC = {".lrc"}

DEFAULT_TEMPLATES = [
    {"id": "welcome", "name": "主题欢迎", "desc": "大标题 + 副标题 + 日期班级", "slots": [
        {"key": "title", "label": "主标题", "type": "text", "default": "元旦快乐"},
        {"key": "subtitle", "label": "副标题", "type": "text", "default": "辞旧迎新 · 共赴新程"},
        {"key": "date", "label": "日期 / 班级", "type": "text", "default": "××班 · 2026.1.1"},
    ]},
    {"id": "speech", "name": "致辞寄语", "desc": "标题 + 长文本致辞", "slots": [
        {"key": "title", "label": "标题", "type": "text", "default": "新年寄语"},
        {"key": "body", "label": "正文", "type": "textarea",
         "default": "愿大家在新的一年里\n心想事成，万事如意。"},
    ]},
    {"id": "quote", "name": "金句引用", "desc": "单句大字 + 出处", "slots": [
        {"key": "text", "label": "金句", "type": "textarea", "default": "凡是过往，皆为序章。"},
        {"key": "source", "label": "出处", "type": "text", "default": "莎士比亚"},
    ]},
    {"id": "card", "name": "节日贺卡", "desc": "贺词 + 祝福语，带边框装饰", "slots": [
        {"key": "title", "label": "贺词", "type": "text", "default": "新年快乐"},
        {"key": "body", "label": "祝福语", "type": "textarea", "default": "祝大家\n健康、快乐、进步！"},
    ]},
    {"id": "program", "name": "节目单", "desc": "节目列表，可高亮当前节目", "slots": [
        {"key": "title", "label": "标题", "type": "text", "default": "元旦班会 · 节目单"},
        {"key": "programs", "label": "节目列表", "type": "list",
         "default": ["1. 开场舞 《新年好》", "2. 独唱 《稻香》", "3. 合唱 《明天会更好》"]},
    ]},
    {"id": "clock", "name": "时钟", "desc": "整屏大字时钟，无内容可编辑", "slots": []},
]


def _load(path: Path, default):
    try:
        return json.loads(path.read_text("utf-8"))
    except FileNotFoundError:
        return default
    except json.JSONDecodeError:
        log.warning("JSON 损坏，使用默认值: %s", path)
        return default


def _save(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), "utf-8")
    os.replace(tmp, path)  # 同目录原子替换，避免写入中断留下半截 JSON


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


class Store:
    def __init__(self) -> None:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        MEDIA_DIR.mkdir(parents=True, exist_ok=True)
        COVER_DIR.mkdir(parents=True, exist_ok=True)
        LRC_DIR.mkdir(parents=True, exist_ok=True)
        existing_templates = _load(DATA_DIR / "templates.json", None)
        if not isinstance(existing_templates, list):
            existing_templates = []
        builtin_ids = {t["id"] for t in DEFAULT_TEMPLATES}
        custom_templates = [
            t for t in existing_templates
            if isinstance(t, dict) and t.get("id") not in builtin_ids
        ]
        # 内置模板以代码定义为准并增量补齐；自定义扩展模板继续保留。
        self.templates = [dict(t) for t in DEFAULT_TEMPLATES] + custom_templates
        _save(DATA_DIR / "templates.json", self.templates)
        self.slides: list[dict] = _load(DATA_DIR / "slides.json", [])
        for s in self.slides:
            s.pop("versions", None)  # 版本存档已移除，清理旧数据
        self.songs: list[dict] = _load(DATA_DIR / "songs.json", [])
        lottery = _load(DATA_DIR / "lottery.json", {"participants": [], "drawn": []})
        if not isinstance(lottery, dict):
            lottery = {}
        self.lottery = {
            "participants": self._clean_names(lottery.get("participants", [])),
            "drawn": [],
        }
        known = set(self.lottery["participants"])
        self.lottery["drawn"] = [
            name for name in self._clean_names(lottery.get("drawn", [])) if name in known
        ]
        playlist = _load(
            DATA_DIR / "playlist.json",
            {"version": 2, "items": [], "auto": False},
        )
        if not isinstance(playlist, dict):
            playlist = {}
        self.playlist = self._normalize_playlist(
            playlist.get("items", []), bool(playlist.get("auto", False)), strict=False,
        )
        if playlist != self.playlist:
            _save(DATA_DIR / "playlist.json", self.playlist)

    # ---------- 版式 ----------
    def get_template(self, tid: str) -> Optional[dict]:
        return next((t for t in self.templates if t["id"] == tid), None)

    # ---------- 幻灯片 ----------
    def _save_slides(self) -> None:
        _save(DATA_DIR / "slides.json", self.slides)

    def get_slide(self, sid: str) -> Optional[dict]:
        return next((s for s in self.slides if s["id"] == sid), None)

    def create_slide(self, template_id: str, name: Optional[str] = None,
                     slots: Optional[dict] = None) -> dict:
        tmpl = self.get_template(template_id)
        if not tmpl:
            raise KeyError(template_id)
        filled: dict = {}
        for s in tmpl["slots"]:
            if slots is not None and s["key"] in slots:
                filled[s["key"]] = slots[s["key"]]
            elif s["type"] == "list":
                filled[s["key"]] = list(s.get("default", []))
            else:
                filled[s["key"]] = s.get("default", "")
        slide = {"id": new_id("sl"), "name": name or tmpl["name"],
                 "templateId": template_id, "slots": filled,
                 "highlight": -1}  # 节目高亮持久化（非节目模板恒为 -1）
        self.slides.append(slide)
        self._save_slides()
        return slide

    def update_slide(self, sid: str, name: Optional[str] = None,
                     slots: Optional[dict] = None,
                     highlight: Optional[int] = None) -> Optional[dict]:
        s = self.get_slide(sid)
        if not s:
            return None
        if name is not None:
            s["name"] = name
        if slots is not None:
            s["slots"] = slots
        if highlight is not None:
            s["highlight"] = highlight
        self._save_slides()
        return s

    def duplicate_slide(self, sid: str) -> Optional[dict]:
        s = self.get_slide(sid)
        if not s:
            return None
        slots = {k: (list(v) if isinstance(v, list) else v) for k, v in s["slots"].items()}
        return self.create_slide(s["templateId"], name=s["name"] + " 副本", slots=slots)

    def delete_slide(self, sid: str) -> bool:
        if not self.get_slide(sid):
            return False
        self.slides = [s for s in self.slides if s["id"] != sid]
        self._save_slides()
        self._remove_playlist_refs("slide", sid)
        return True

    # ---------- 歌曲 ----------
    def _save_songs(self) -> None:
        _save(DATA_DIR / "songs.json", self.songs)

    def get_song(self, sid: str) -> Optional[dict]:
        return next((s for s in self.songs if s["id"] == sid), None)

    async def add_song(self, upload: UploadFile, cover: Optional[UploadFile] = None,
                       title: Optional[str] = None, artist: Optional[str] = None,
                       lyric: Optional[UploadFile] = None) -> dict:
        ext = Path(upload.filename or "x.mp3").suffix.lower()
        if ext not in ALLOWED_AUDIO:
            raise ValueError(f"不支持的音频格式 {ext}，支持: " + " / ".join(sorted(ALLOWED_AUDIO)))
        cover_ext = None
        if cover and cover.filename:
            cover_ext = Path(cover.filename).suffix.lower()
            if cover_ext not in ALLOWED_COVER:
                raise ValueError(f"不支持的封面格式 {cover_ext}，支持: " + " / ".join(sorted(ALLOWED_COVER)))
        sid = new_id("s")
        fname = f"{sid}{ext}"
        dest = MEDIA_DIR / fname
        with dest.open("wb") as f:
            while chunk := await upload.read(1024 * 1024):
                f.write(chunk)
        cover_name = None
        if cover_ext:
            cover_name = f"{sid}{cover_ext}"
            with (COVER_DIR / cover_name).open("wb") as f:
                while chunk := await cover.read(1024 * 1024):
                    f.write(chunk)
        lyric_name = None
        if lyric and lyric.filename:
            lrc_ext = Path(lyric.filename).suffix.lower()
            if lrc_ext not in ALLOWED_LRC:
                raise ValueError("歌词仅支持 .lrc 文件")
            lyric_name = f"{sid}.lrc"
            with (LRC_DIR / lyric_name).open("wb") as f:
                while chunk := await lyric.read(1024 * 1024):
                    f.write(chunk)
        song = {"id": sid, "file": fname, "cover": cover_name,
                "title": (title or "").strip() or Path(upload.filename).stem,
                "artist": (artist or "").strip(), "lyrics_file": lyric_name}
        self.songs.append(song)
        self._save_songs()
        return song

    def update_song_lyrics(self, sid: str, lyric: UploadFile) -> Optional[dict]:
        """替换歌词文件（同名覆盖）；返回更新后的歌曲。"""
        s = self.get_song(sid)
        if not s:
            return None
        if not lyric.filename:
            raise ValueError("请选择 .lrc 歌词文件")
        if Path(lyric.filename).suffix.lower() not in ALLOWED_LRC:
            raise ValueError("歌词仅支持 .lrc 文件")
        name = f"{s['id']}.lrc"
        with (LRC_DIR / name).open("wb") as f:
            while chunk := lyric.file.read(1024 * 1024):
                f.write(chunk)
        s["lyrics_file"] = name
        self._save_songs()
        return s

    def clear_song_lyrics(self, sid: str) -> bool:
        s = self.get_song(sid)
        if not s:
            return False
        if s.get("lyrics_file"):
            try:
                (LRC_DIR / s["lyrics_file"]).unlink(missing_ok=True)
            except OSError:
                pass
            s["lyrics_file"] = None
            self._save_songs()
        return True

    def delete_song(self, sid: str) -> bool:
        s = self.get_song(sid)
        if not s:
            return False
        self.songs = [x for x in self.songs if x["id"] != sid]
        self._save_songs()
        self._remove_playlist_refs("song", sid)
        try:
            (MEDIA_DIR / s["file"]).unlink(missing_ok=True)
        except OSError:
            pass
        if s.get("cover"):
            try:
                (COVER_DIR / s["cover"]).unlink(missing_ok=True)
            except OSError:
                pass
        if s.get("lyrics_file"):
            try:
                (LRC_DIR / s["lyrics_file"]).unlink(missing_ok=True)
            except OSError:
                pass
        return True

    # ---------- 现场抽签 ----------
    @staticmethod
    def _clean_names(values) -> list[str]:
        if not isinstance(values, list):
            return []
        seen: set[str] = set()
        names: list[str] = []
        for value in values:
            name = str(value).strip()
            if name and name not in seen:
                seen.add(name)
                names.append(name)
        return names

    def _save_lottery(self) -> None:
        _save(DATA_DIR / "lottery.json", self.lottery)

    def get_lottery(self) -> dict:
        drawn = set(self.lottery["drawn"])
        return {
            "participants": list(self.lottery["participants"]),
            "drawn": list(self.lottery["drawn"]),
            "remaining": [n for n in self.lottery["participants"] if n not in drawn],
        }

    def set_lottery_participants(self, values) -> dict:
        participants = self._clean_names(values)
        known = set(participants)
        self.lottery = {
            "participants": participants,
            "drawn": [n for n in self.lottery["drawn"] if n in known],
        }
        self._save_lottery()
        return self.get_lottery()

    def draw_lottery(self) -> Optional[str]:
        current = self.get_lottery()
        candidates = current["remaining"]
        if not candidates:
            return None
        winner = secrets.choice(candidates)
        self.lottery["drawn"].append(winner)
        self._save_lottery()
        return winner

    def reset_lottery_draws(self) -> dict:
        self.lottery["drawn"] = []
        self._save_lottery()
        return self.get_lottery()

    # ---------- 导播播放列表 ----------
    def _normalize_playlist(self, items, auto: bool, strict: bool = True) -> dict:
        if not isinstance(items, list):
            if strict:
                raise ValueError("导播列表格式不正确")
            items = []
        songs = {s["id"] for s in self.songs}
        slides = {s["id"] for s in self.slides}
        used: set[str] = set()
        cleaned: list[dict] = []
        for raw in items:
            if not isinstance(raw, dict):
                continue
            typ = raw.get("type")
            ref_id = str(raw.get("refId", ""))
            valid = (typ == "song" and ref_id in songs) or (
                typ == "slide" and ref_id in slides
            )
            if not valid:
                if strict:
                    raise ValueError("导播列表包含不存在的节目")
                continue
            item_id = str(raw.get("id") or "")
            if not item_id.startswith("pl_") or item_id in used:
                item_id = new_id("pl")
            used.add(item_id)
            duration = None
            if typ == "slide":
                try:
                    raw_duration = raw.get("duration", 10)
                    duration = None if raw_duration is None else max(
                        1.0, min(3600.0, float(raw_duration))
                    )
                except (TypeError, ValueError):
                    duration = 10.0
            item = {"id": item_id, "type": typ, "refId": ref_id}
            if typ == "song":
                item["autoPlay"] = bool(raw.get("autoPlay", True))
            else:
                item["duration"] = duration
            cleaned.append(item)
        return {"version": 2, "items": cleaned, "auto": bool(auto)}

    def _save_playlist(self) -> None:
        _save(DATA_DIR / "playlist.json", self.playlist)

    def get_playlist(self) -> dict:
        pruned = self._normalize_playlist(
            self.playlist["items"], self.playlist["auto"], strict=False,
        )
        if pruned != self.playlist:
            self.playlist = pruned
            self._save_playlist()
        return {
            "version": 2,
            "items": [dict(item) for item in self.playlist["items"]],
            "auto": self.playlist["auto"],
        }

    def set_playlist(self, items, auto: Optional[bool] = None) -> dict:
        next_auto = self.playlist["auto"] if auto is None else bool(auto)
        self.playlist = self._normalize_playlist(items, next_auto, strict=True)
        self._save_playlist()
        return self.get_playlist()

    def insert_playlist_item(self, typ: str, ref_id: str, position: Optional[int] = None,
                             auto_play: bool = True,
                             duration: Optional[float] = 10.0) -> dict:
        items = [dict(item) for item in self.playlist["items"]]
        raw = {"id": new_id("pl"), "type": typ, "refId": ref_id}
        if typ == "song":
            raw["autoPlay"] = bool(auto_play)
        else:
            raw["duration"] = duration
        pos = len(items) if position is None else int(position)
        if pos < 0 or pos > len(items):
            raise ValueError("插入位置超出播放列表范围")
        items.insert(pos, raw)
        self.playlist = self._normalize_playlist(
            items, self.playlist["auto"], strict=True,
        )
        self._save_playlist()
        return self.get_playlist()

    def insert_slide_page(self, template_id: str, position: Optional[int] = None,
                          name: Optional[str] = None,
                          duration: Optional[float] = 10.0) -> dict:
        if not self.get_template(template_id):
            raise KeyError(template_id)
        items = [dict(item) for item in self.playlist["items"]]
        pos = len(items) if position is None else int(position)
        if pos < 0 or pos > len(items):
            raise ValueError("插入位置超出播放列表范围")
        slide = self.create_slide(template_id, name=name)
        items.insert(pos, {
            "id": new_id("pl"),
            "type": "slide",
            "refId": slide["id"],
            "duration": duration,
        })
        self.playlist = self._normalize_playlist(
            items, self.playlist["auto"], strict=True,
        )
        self._save_playlist()
        return {"slide": slide, "playlist": self.get_playlist()}

    def update_playlist_item(self, item_id: str, auto_play: Optional[bool] = None,
                             duration: Optional[float] = None,
                             update_duration: bool = False) -> dict:
        raw = next(
            (item for item in self.playlist["items"] if item["id"] == item_id),
            None,
        )
        if not raw:
            raise KeyError(item_id)
        if raw["type"] == "song" and auto_play is not None:
            raw["autoPlay"] = bool(auto_play)
        if raw["type"] == "slide" and update_duration:
            raw["duration"] = None if duration is None else max(
                1.0, min(3600.0, float(duration))
            )
        self.playlist = self._normalize_playlist(
            self.playlist["items"], self.playlist["auto"], strict=True,
        )
        self._save_playlist()
        return self.get_playlist()

    def delete_playlist_item(self, item_id: str) -> dict:
        if not any(item["id"] == item_id for item in self.playlist["items"]):
            raise KeyError(item_id)
        self.playlist["items"] = [
            item for item in self.playlist["items"] if item["id"] != item_id
        ]
        self._save_playlist()
        return self.get_playlist()

    def reorder_playlist(self, item_ids: list[str]) -> dict:
        items = self.playlist["items"]
        current_ids = [item["id"] for item in items]
        if len(item_ids) != len(current_ids) or set(item_ids) != set(current_ids):
            raise ValueError("排序列表与现有播放列表不一致")
        by_id = {item["id"]: item for item in items}
        self.playlist["items"] = [by_id[item_id] for item_id in item_ids]
        self._save_playlist()
        return self.get_playlist()

    def _remove_playlist_refs(self, typ: str, ref_id: str) -> None:
        old_len = len(self.playlist["items"])
        self.playlist["items"] = [
            item for item in self.playlist["items"]
            if not (item["type"] == typ and item["refId"] == ref_id)
        ]
        if len(self.playlist["items"]) != old_len:
            self._save_playlist()


store = Store()
