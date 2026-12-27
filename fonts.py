"""字体资源管理：上传字体落盘 + 探测本机已安装字体。

控制台上传的 TTF/OTF/WOFF 字体，或从控制台本机挑选的字体，都会复制到
media/fonts/ 并以独立的 @font-face 家族名下发给大屏，
因此即使 display 端没有安装该字体也能正常显示。
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import Optional

from store import DATA_DIR, MEDIA_ROOT, _save

log = logging.getLogger("party")

FONT_DIR = MEDIA_ROOT / "fonts"
FONT_INDEX = DATA_DIR / "fonts.json"
ALLOWED_FONT_EXT = {".ttf", ".otf", ".ttc", ".woff", ".woff2"}
MAX_FONT_SIZE = 25 * 1024 * 1024
FONT_FAMILY_SAFE = re.compile(r"^[\w\s,\-\"']+$")

# 常见 TrueType/OpenType 魔数，避免把任意文件当字体落盘
FONT_MAGIC = (
    b"\x00\x01\x00\x00",  # TrueType
    b"true",              # Apple TrueType
    b"OTTO",              # OpenType CFF
    b"ttcf",              # TrueType Collection
    b"wOFF",              # WOFF
    b"wOF2",              # WOFF2
)

SUFFIX = re.compile(r"\s*\((?:TrueType|OpenType|TrueType Collection|All Resolutions| scalable|Type 1)\)\s*$", re.I)


def ensure_dir() -> None:
    FONT_DIR.mkdir(parents=True, exist_ok=True)


def _load_index() -> list[dict]:
    try:
        data = json.loads(FONT_INDEX.read_text("utf-8"))
        return [f for f in data if isinstance(f, dict) and f.get("id") and f.get("file")]
    except (FileNotFoundError, json.JSONDecodeError):
        return []


def _save_index(items: list[dict]) -> None:
    _save(FONT_INDEX, items)


def list_fonts() -> list[dict]:
    """返回已上传/已安装的字体描述符。"""
    ensure_dir()
    items = []
    for f in _load_index():
        if (FONT_DIR / f["file"]).is_file():
            items.append({
                "id": f["id"],
                "family": f["family"],
                "label": f.get("label") or f["family"],
                "file": f["file"],
                "ext": f.get("ext") or Path(f["file"]).suffix.lower(),
                "url": "/media/fonts/" + f["file"],
                "source": f.get("source", "upload"),
            })
    return items


def _system_font_dirs() -> list[Path]:
    dirs = []
    windir = os.environ.get("WINDIR", r"C:\Windows")
    dirs.append(Path(windir) / "Fonts")
    local = os.environ.get("LOCALAPPDATA")
    if local:
        dirs.append(Path(local) / "Microsoft" / "Windows" / "Fonts")
    return [d for d in dirs if d.is_dir()]


def _clean_family(name: str) -> str:
    return SUFFIX.sub("", name).strip()


def list_local_fonts() -> list[str]:
    """探测控制台本机已安装字体名（Windows 注册表优先，其它系统扫描字体目录）。"""
    found: dict[str, None] = {}
    try:
        import winreg
        for hive, path in (
            (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"),
            (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"),
        ):
            try:
                with winreg.OpenKey(hive, path) as key:
                    i = 0
                    while True:
                        try:
                            name, value, _ = winreg.EnumValue(key, i)
                            i += 1
                        except OSError:
                            break
                        family = _clean_family(name)
                        if family and len(family) <= 120:
                            found[family] = None
            except OSError:
                continue
    except ImportError:
        pass

    # 注册表已给出真实家族名，避免目录扫描把文件名当字体名混入（如 HarmonyOS_Sans_Black）
    if not found:
        for d in (_system_font_dirs() + [Path("/usr/share/fonts"), Path("/Library/Fonts"),
                                        Path.home() / "Library" / "Fonts"]):
            if not d.is_dir():
                continue
            for p in d.rglob("*"):
                if p.suffix.lower() in ALLOWED_FONT_EXT and p.is_file():
                    family = _clean_family(p.stem)
                    if family and len(family) <= 120:
                        found[family] = None
    return sorted(found, key=lambda s: (s.lower(), s))


def _local_font_path(family: str) -> Optional[Path]:
    """按家族名找回本机字体文件（优先注册表，再按目录文件名匹配）。"""
    try:
        import winreg
        for hive, path in (
            (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"),
            (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"),
        ):
            try:
                with winreg.OpenKey(hive, path) as key:
                    i = 0
                    while True:
                        try:
                            name, value, _ = winreg.EnumValue(key, i)
                            i += 1
                        except OSError:
                            break
                        if _clean_family(name) != family:
                            continue
                        for part in str(value).split(","):
                            part = part.strip()
                            p = Path(part)
                            if not p.is_absolute():
                                p = _system_font_dirs()[0] / part
                            if p.is_file() and p.suffix.lower() in ALLOWED_FONT_EXT:
                                return p
            except OSError:
                continue
    except ImportError:
        pass

    for d in (_system_font_dirs() + [Path("/usr/share/fonts"), Path("/Library/Fonts"),
                                    Path.home() / "Library" / "Fonts"]):
        if not d.is_dir():
            continue
        for p in d.rglob("*"):
            if p.is_file() and p.suffix.lower() in ALLOWED_FONT_EXT and _clean_family(p.stem) == family:
                return p
    return None


def _add_font(data: bytes, ext: str, label: str, source: str) -> dict:
    ensure_dir()
    if not data or len(data) > MAX_FONT_SIZE:
        raise ValueError("字体文件为空或超过 25MB")
    if not data.startswith(FONT_MAGIC):
        raise ValueError("不是有效的 TTF / OTF / WOFF 字体文件")
    fid = "f_" + uuid.uuid4().hex[:10]
    family = "WBFont_" + fid[2:]
    fname = f"{fid}{ext}"
    (FONT_DIR / fname).write_bytes(data)
    entry = {
        "id": fid, "family": family, "label": label[:80],
        "file": fname, "ext": ext, "source": source,
    }
    items = _load_index()
    items.append(entry)
    _save_index(items)
    return {
        "id": fid, "family": family, "label": entry["label"],
        "file": fname, "ext": ext, "url": "/media/fonts/" + fname,
        "source": source,
    }


def register_upload(data: bytes, filename: str) -> dict:
    ext = Path(filename or "font.ttf").suffix.lower()
    if ext not in ALLOWED_FONT_EXT:
        raise ValueError("仅支持 .ttf / .otf / .ttc / .woff / .woff2 字体文件")
    label = _clean_family(Path(filename).stem) or "自定义字体"
    return _add_font(data, ext, label, "upload")


def install_local(family: str) -> dict:
    """把控制台本机字体复制到媒体目录，确保大屏端无需安装也能显示。"""
    family = _clean_family(str(family or ""))
    if not family or len(family) > 120:
        raise ValueError("未找到指定的本机字体")
    # 同名本机字体只复制一次
    for item in list_fonts():
        if item["source"] == "local" and item["label"] == family:
            return item
    path = _local_font_path(family)
    if not path:
        raise ValueError(f"本机未找到字体：{family}")
    data = path.read_bytes()
    return _add_font(data, path.suffix.lower(), family, "local")


def delete_font(fid: str) -> bool:
    items = _load_index()
    keep = []
    removed = False
    for item in items:
        if item.get("id") == fid:
            try:
                (FONT_DIR / item["file"]).unlink(missing_ok=True)
            except OSError:
                pass
            removed = True
        else:
            keep.append(item)
    if removed:
        _save_index(keep)
    return removed
