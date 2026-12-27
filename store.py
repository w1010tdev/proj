"""数据持久化：版式（内置只读）、幻灯片库、歌曲库。"""
from __future__ import annotations

import html
import json
import logging
import os
import re
import uuid
from pathlib import Path
from typing import Optional

from fastapi import UploadFile

from media_meta import read_audio_metadata

log = logging.getLogger("party")

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
MEDIA_ROOT = ROOT / "media"
MEDIA_DIR = MEDIA_ROOT / "songs"
COVER_DIR = MEDIA_ROOT / "covers"
LRC_DIR = MEDIA_ROOT / "lrcs"

ALLOWED_AUDIO = {".mp3", ".m4a", ".aac", ".ogg", ".wav", ".flac"}
ALLOWED_COVER = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
# .lrc = 逐行时间；.yrc = 逐词时间（网易云 YRC / QQ QRC）；.ttml = Apple Music / AMLL 逐词 XML。
# 解析在 static/js/lyrics.js。
ALLOWED_LRC = {".lrc", ".yrc", ".ttml"}
LYRIC_HINT = "歌词仅支持 .lrc / .yrc / .ttml 文件"

# 「自定义 HTML」页的出厂内容：一段能直接跑通的最小示例，方便照着改。
DEFAULT_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; height: 100vh; display: grid; place-items: center;
         background: #FAF5EC; color: #342D26;
         font-family: "Songti SC", "STSong", "SimSun", serif; }
  h1 { margin: 0; font-size: 11vh; letter-spacing: .08em; color: #C23A26; }
  p { margin: 2vh 0 0; font-size: 3vh; letter-spacing: .3em; color: #867A6C; }
</style>
</head>
<body>
  <h1>自定义页面</h1>
  <p>把这里换成你自己的 HTML</p>
</body>
</html>"""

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
    {"id": "lottery", "name": "随机抽人", "desc": "编辑名单后，在右侧逐位抽取并在大屏揭晓", "slots": [
        {"key": "title", "label": "标题", "type": "text", "default": "随机抽人"},
        {"key": "subtitle", "label": "副标题", "type": "text", "default": "看看今天的幸运儿是谁"},
        {"key": "participants", "label": "参与名单", "type": "list",
         "default": ["张三", "李四", "王五", "赵六", "陈晨", "林一"]},
        {"key": "winner", "label": "当前结果", "type": "text", "default": "", "editor": "hidden"},
        {"key": "drawn", "label": "已抽名单", "type": "list", "default": [], "editor": "hidden"},
    ]},
    # type=code：管理台给等宽代码框，并可从 .html 文件导入
    {"id": "html", "name": "自定义 HTML", "desc": "整页 HTML 源码，在沙盒 iframe 里渲染，可写任意排版与动效",
     "slots": [
        {"key": "html", "label": "HTML 源码", "type": "code", "default": DEFAULT_HTML},
    ]},
]  # 内置版式以代码为准，启动时增量合并进 templates.json

# 歌曲播放器配置（data/settings.json）：mode 控制经典 / AMLL 外观，
# amll 控制 AMLL 歌词/左侧歌曲信息的字体、字号、字重、宽度与当前行位置。
_DEFAULT_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
DEFAULT_PLAYER_CONFIG = {
    "mode": "classic",
    "amll": {
        "fontFamily": _DEFAULT_FONT,
        "fontSize": 48,
        "fontWeight": 600,
        "width": 720,         # 歌词宽度（px，300–4000）
        "alignPos": 50,       # 正在播放行高度：0% 最顶，100% 最底
        "infoFontFamily": _DEFAULT_FONT,
        "infoFontSize": 40,   # 左侧歌名字号（歌手按 0.55 倍缩放）
        "infoFontWeight": 700,
        "renderScale": 50,    # AMLL 流动背景渲染精度（%，相对 devicePixelRatio）
        "fps": 30,            # AMLL 流动背景最大帧率
        "blurIntensity": 70,  # 歌词焦外模糊强度（0–100%，0 关闭、100 最强）
    },
}
FONT_SAFE = re.compile(r"^[\w\s,\-\"']+$")
AMLL_RANGES = (
    ("fontSize", 24, 96),
    ("fontWeight", 100, 900),
    ("width", 300, 4000),
    ("alignPos", 0, 100),
    ("infoFontSize", 20, 80),
    ("infoFontWeight", 100, 900),
    ("renderScale", 25, 150),
    ("fps", 15, 120),
    ("blurIntensity", 0, 100),
)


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
        for s in self.songs:
            s.setdefault("lyricsOffset", 0.0)  # 歌词相对音频的偏移（秒）：正=延后，负=提前
        playlist = _load(
            DATA_DIR / "playlist.json",
            {"version": 3, "items": []},
        )
        if not isinstance(playlist, dict):
            playlist = {}
        self.playlist = self._normalize_playlist(
            playlist.get("items", []), strict=False,
        )
        if playlist != self.playlist:
            _save(DATA_DIR / "playlist.json", self.playlist)
        self.player_config = self._normalize_player_config(
            _load(DATA_DIR / "settings.json", {})
        )
        _save(DATA_DIR / "settings.json", self.player_config)

    # ---------- 播放器配置 ----------
    def _normalize_player_config(self, raw: dict,
                                 base: Optional[dict] = None) -> dict:
        base = base or DEFAULT_PLAYER_CONFIG
        cfg = {
            "mode": base["mode"],
            "amll": dict(base["amll"]),
        }
        if not isinstance(raw, dict):
            return cfg
        if raw.get("mode") in ("classic", "amll"):
            cfg["mode"] = raw["mode"]
        amll = raw.get("amll")
        if isinstance(amll, dict):
            for key in ("fontFamily", "infoFontFamily"):
                font = amll.get(key)
                if isinstance(font, str) and 1 <= len(font) <= 160 and FONT_SAFE.match(font):
                    cfg["amll"][key] = font.strip()
            for key, lo, hi in AMLL_RANGES:
                try:
                    v = int(amll[key])
                except (KeyError, TypeError, ValueError):
                    continue
                # 旧百分比配置（30–80）迁移成 px：30→300，80→800
                if key == "width" and 0 < v < 300:
                    v *= 10
                cfg["amll"][key] = max(lo, min(hi, v))
        return cfg

    def update_player_config(self, patch: dict) -> dict:
        """合并控制台的播放器设置并写盘；只接受白名单字段与合法范围。"""
        merged = {
            "mode": patch.get("mode", self.player_config["mode"]),
            "amll": {**self.player_config["amll"], **(patch.get("amll") or {})},
        }
        self.player_config = self._normalize_player_config(merged, base=self.player_config)
        _save(DATA_DIR / "settings.json", self.player_config)
        return self.player_config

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

    def _lyrics_basic_info(self, path: Path) -> tuple[Optional[str], Optional[str]]:
        """TTML 的 <ttm:title> / <ttm:artist> 作为音频标签之后的兜底。"""
        try:
            text = path.read_bytes()[:16384].decode("utf-8", "replace")
        except OSError:
            return None, None

        def pick(tag: str) -> Optional[str]:
            m = re.search(
                rf"<(?:ttm:)?{tag}\b[^>]*>([\s\S]*?)</(?:ttm:)?{tag}>", text, re.I)
            if not m:
                return None
            return html.unescape(re.sub(r"<[^>]+>", "", m.group(1))).strip() or None

        return pick("title"), pick("artist")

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
        lrc_ext = None
        if lyric and lyric.filename:
            lrc_ext = Path(lyric.filename).suffix.lower()
            if lrc_ext not in ALLOWED_LRC:
                raise ValueError(LYRIC_HINT)
        sid = new_id("s")
        fname = f"{sid}{ext}"
        dest = MEDIA_DIR / fname
        with dest.open("wb") as f:
            while chunk := await upload.read(1024 * 1024):
                f.write(chunk)
        # 手填 > 音频标签 > TTML 元数据 > 文件名；手填永远优先
        meta = read_audio_metadata(dest)
        lyric_name = None
        lrc_title = lrc_artist = None
        if lrc_ext:
            lyric_name = f"{sid}{lrc_ext}"  # 保留扩展名：大屏据此知道是逐行还是逐词
            with (LRC_DIR / lyric_name).open("wb") as f:
                while chunk := await lyric.read(1024 * 1024):
                    f.write(chunk)
            if lrc_ext == ".ttml":
                lrc_title, lrc_artist = self._lyrics_basic_info(LRC_DIR / lyric_name)
        cover_name = None
        if cover_ext:
            cover_name = f"{sid}{cover_ext}"
            with (COVER_DIR / cover_name).open("wb") as f:
                while chunk := await cover.read(1024 * 1024):
                    f.write(chunk)
        elif meta["cover"]:
            cov_ext, cov_bytes = meta["cover"]
            if cov_ext in ALLOWED_COVER:
                cover_name = f"{sid}{cov_ext}"
                (COVER_DIR / cover_name).write_bytes(cov_bytes)
        song = {"id": sid, "file": fname, "cover": cover_name,
                "title": (title or "").strip() or meta["title"] or lrc_title
                         or Path(upload.filename).stem,
                "artist": (artist or "").strip() or meta["artist"] or lrc_artist or "",
                "lyrics_file": lyric_name, "lyricsOffset": 0.0}
        self.songs.append(song)
        self._save_songs()
        return song

    def update_song_lyrics(self, sid: str, lyric: UploadFile) -> Optional[dict]:
        """替换歌词文件（同名覆盖）；返回更新后的歌曲。"""
        s = self.get_song(sid)
        if not s:
            return None
        if not lyric.filename:
            raise ValueError("请选择 .lrc / .yrc 歌词文件")
        ext = Path(lyric.filename).suffix.lower()
        if ext not in ALLOWED_LRC:
            raise ValueError(LYRIC_HINT)
        name = f"{s['id']}{ext}"
        with (LRC_DIR / name).open("wb") as f:
            while chunk := lyric.file.read(1024 * 1024):
                f.write(chunk)
        old = s.get("lyrics_file")
        if old and old != name:  # 换格式（lrc ↔ yrc）时清掉旧文件，避免留孤儿
            try:
                (LRC_DIR / old).unlink(missing_ok=True)
            except OSError:
                pass
        s["lyrics_file"] = name
        self._save_songs()
        return s

    def set_song_lyrics_text(self, sid: str, text: str,
                             ext: Optional[str] = None) -> Optional[dict]:
        """直接用文本覆盖歌词文件（UTF-8 原子写）。ext 省略时沿用现有歌词的格式。"""
        s = self.get_song(sid)
        if not s:
            return None
        current = Path(s.get("lyrics_file") or "").suffix.lower()
        want = (ext or "").strip().lower() or current or ".lrc"
        if not want.startswith("."):
            want = "." + want
        if want not in ALLOWED_LRC:
            raise ValueError(LYRIC_HINT)
        name = f"{s['id']}{want}"
        path = LRC_DIR / name
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(text, "utf-8")
        os.replace(tmp, path)
        old = s.get("lyrics_file")
        if old and old != name:  # 换格式（lrc ↔ yrc）时清掉旧文件
            try:
                (LRC_DIR / old).unlink(missing_ok=True)
            except OSError:
                pass
        s["lyrics_file"] = name
        self._save_songs()
        return s

    def set_song_lyrics_offset(self, sid: str, offset: float) -> Optional[dict]:
        """歌词延迟微调（秒）：正=歌词延后，负=歌词提前；限幅 ±10s、精度 0.05s。"""
        s = self.get_song(sid)
        if not s:
            return None
        value = max(-10.0, min(10.0, float(offset)))
        s["lyricsOffset"] = round(value * 20) / 20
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

    # ---------- 导播播放列表 ----------
    def _normalize_playlist(self, items, strict: bool = True) -> dict:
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
            item = {"id": item_id, "type": typ, "refId": ref_id}
            cleaned.append(item)
        return {"version": 3, "items": cleaned}

    def _save_playlist(self) -> None:
        _save(DATA_DIR / "playlist.json", self.playlist)

    def get_playlist(self) -> dict:
        pruned = self._normalize_playlist(
            self.playlist["items"], strict=False,
        )
        if pruned != self.playlist:
            self.playlist = pruned
            self._save_playlist()
        return {
            "version": 3,
            "items": [dict(item) for item in self.playlist["items"]],
        }

    def set_playlist(self, items) -> dict:
        self.playlist = self._normalize_playlist(items, strict=True)
        self._save_playlist()
        return self.get_playlist()

    def insert_playlist_item(self, typ: str, ref_id: str,
                             position: Optional[int] = None) -> dict:
        items = [dict(item) for item in self.playlist["items"]]
        raw = {"id": new_id("pl"), "type": typ, "refId": ref_id}
        pos = len(items) if position is None else int(position)
        if pos < 0 or pos > len(items):
            raise ValueError("插入位置超出播放列表范围")
        items.insert(pos, raw)
        self.playlist = self._normalize_playlist(items, strict=True)
        self._save_playlist()
        return self.get_playlist()

    def insert_slide_page(self, template_id: str, position: Optional[int] = None,
                          name: Optional[str] = None) -> dict:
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
        })
        self.playlist = self._normalize_playlist(items, strict=True)
        self._save_playlist()
        return {"slide": slide, "playlist": self.get_playlist()}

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
