"""读取音频文件的标题、歌手、内嵌封面（仅标准库，不新增依赖）。

覆盖常见容器：MP3(ID3v2)、M4A/AAC(MP4 ilst)、FLAC(Vorbis comment + PICTURE)、
Ogg(Vorbis/Opus comment)、WAV(RIFF INFO / id3 chunk)。读取失败一律返回空值，
由调用方回退到用户手填或文件名。
"""
from __future__ import annotations

import base64
import struct
from pathlib import Path
from typing import Optional

EMPTY = {"title": None, "artist": None, "cover": None}


def _clean(value: str) -> Optional[str]:
    value = (value or "").strip("\x00 \t\r\n")
    return value or None


def guess_image_ext(blob: bytes, mime: str = "") -> Optional[str]:
    """按魔数优先、MIME 兜底判断封面扩展名；不支持的格式返回 None。"""
    if blob.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if blob.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if blob.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if blob[:4] == b"RIFF" and blob[8:12] == b"WEBP":
        return ".webp"
    m = (mime or "").lower()
    for key, ext in (("jpeg", ".jpg"), ("png", ".png"), ("webp", ".webp"), ("gif", ".gif")):
        if key in m:
            return ext
    return None


def _syncsafe(raw: bytes) -> int:
    return (raw[0] << 21) | (raw[1] << 14) | (raw[2] << 7) | raw[3]


def _id3_text(frame: bytes) -> Optional[str]:
    if len(frame) < 2:
        return None
    enc = frame[0]
    codec = {0: "latin-1", 1: "utf-16", 2: "utf-16-be", 3: "utf-8"}.get(enc, "utf-8")
    raw = frame[1:]
    if enc == 1 and not raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        raw = b"\xff\xfe" + raw
    try:
        text = raw.decode(codec, errors="replace")
    except LookupError:
        text = raw.decode("utf-8", errors="replace")
    return _clean(text.split("\x00")[0])


def _null_term(data: bytes, pos: int, enc: int) -> tuple[bytes, int]:
    step = 2 if enc in (1, 2) else 1
    while pos + step <= len(data):
        if data[pos:pos + step] == b"\x00" * step:
            return data[pos:pos + step], pos + step
        pos += step
    return b"", len(data)


def _id3_pic(frame: bytes, major: int) -> Optional[tuple[str, bytes]]:
    if len(frame) < 5:
        return None
    enc = frame[0]
    if major == 2:
        mime = {"JPG": "image/jpeg", "PNG": "image/png", "GIF": "image/gif"}.get(
            frame[1:4].decode("latin-1", "replace").upper(), "")
        pos = 4
        _, pos = _null_term(frame, pos, 0)  # v2.2 描述以单字节 0 结束
        pos += 1  # picture type
    else:
        rest, pos = _null_term(frame, 1, 0)
        mime = rest.decode("latin-1", "replace").strip()
        if pos >= len(frame):
            return None
        pos += 1  # picture type
        _, pos = _null_term(frame, pos, enc)
    blob = frame[pos:]
    ext = guess_image_ext(blob, mime)
    return (ext, blob) if ext and blob else None


def _id3v2(data: bytes) -> Optional[dict]:
    if len(data) < 10 or data[:3] != b"ID3":
        return None
    major = data[3]
    if major not in (2, 3, 4):
        return None
    flags = data[5]
    size = _syncsafe(data[6:10])
    body = data[10:min(len(data), 10 + size)]
    if flags & 0x80:  # unsynchronisation
        body = body.replace(b"\xff\x00", b"\xff")
    pos = 0
    if flags & 0x40 and len(body) >= 4:  # extended header
        ext = _syncsafe(body[:4]) if major == 4 else struct.unpack(">I", body[:4])[0]
        pos = (ext if major == 4 else 4 + ext)
    meta = dict(EMPTY)
    head = 6 if major == 2 else 10
    while pos + head <= len(body):
        if major == 2:
            fid = body[pos:pos + 3].decode("latin-1", "replace")
            sz = int.from_bytes(body[pos + 3:pos + 6], "big")
        else:
            fid = body[pos:pos + 4].decode("latin-1", "replace")
            sz = _syncsafe(body[pos + 4:pos + 8]) if major == 4 \
                else int.from_bytes(body[pos + 4:pos + 8], "big")
        pos += head
        if sz <= 0 or pos + sz > len(body):
            break
        frame = body[pos:pos + sz]
        pos += sz
        if fid in ("TIT2", "TT2") and not meta["title"]:
            meta["title"] = _id3_text(frame)
        elif fid in ("TPE1", "TP1") and not meta["artist"]:
            meta["artist"] = _id3_text(frame)
        elif fid in ("APIC", "PIC") and not meta["cover"]:
            meta["cover"] = _id3_pic(frame, major)
    return meta


def _mp4_atoms(data: bytes, start: int, end: int):
    pos = start
    while pos + 8 <= end:
        size = struct.unpack(">I", data[pos:pos + 4])[0]
        typ = data[pos + 4:pos + 8]
        head = 8
        if size == 1:
            if pos + 16 > end:
                break
            size = struct.unpack(">Q", data[pos + 8:pos + 16])[0]
            head = 16
        elif size == 0:
            size = end - pos
        if size < head or pos + size > end:
            break
        yield typ, pos + head, pos + size
        pos += size


def _mp4_data_atom(data: bytes, start: int, end: int) -> bytes:
    for typ, s, e in _mp4_atoms(data, start, end):
        if typ == b"data" and e - s >= 8:
            return data[s + 8:e]
    return b""


def _mp4_ilst(data: bytes, start: int, end: int) -> dict:
    meta = dict(EMPTY)
    for typ, s, e in _mp4_atoms(data, start, end):
        if typ != b"ilst":
            continue
        for key, ks, ke in _mp4_atoms(data, s, e):
            if key == b"\xa9nam" and not meta["title"]:
                meta["title"] = _clean(_mp4_data_atom(data, ks, ke).decode("utf-8", "replace"))
            elif key == b"\xa9ART" and not meta["artist"]:
                meta["artist"] = _clean(_mp4_data_atom(data, ks, ke).decode("utf-8", "replace"))
            elif key == b"covr" and not meta["cover"]:
                blob = _mp4_data_atom(data, ks, ke)
                ext = guess_image_ext(blob)
                if ext and blob:
                    meta["cover"] = (ext, blob)
    return meta


def _mp4(data: bytes) -> Optional[dict]:
    if len(data) < 12:
        return None
    meta = dict(EMPTY)
    for typ, s, e in _mp4_atoms(data, 0, len(data)):
        if typ != b"moov":
            continue
        for inner, s2, e2 in _mp4_atoms(data, s, e):
            if inner == b"udta":
                for sub, s3, e3 in _mp4_atoms(data, s2, e2):
                    if sub == b"meta" and e3 - s3 >= 4:
                        found = _mp4_ilst(data, s3 + 4, e3)
                        for k in meta:
                            meta[k] = meta[k] or found[k]
            elif inner == b"meta" and e2 - s2 >= 4:
                found = _mp4_ilst(data, s2 + 4, e2)
                for k in meta:
                    meta[k] = meta[k] or found[k]
    return meta if any(meta.values()) else None


def _vorbis_comments(data: bytes, endian: str = "<I") -> dict:
    if len(data) < 4:
        return {}
    vendor_len = struct.unpack(endian, data[:4])[0]
    pos = 4 + min(vendor_len, len(data) - 4)
    if pos + 4 > len(data):
        return {}
    count = struct.unpack(endian, data[pos:pos + 4])[0]
    pos += 4
    out = {}
    for _ in range(min(count, 500)):
        if pos + 4 > len(data):
            break
        ln = struct.unpack(endian, data[pos:pos + 4])[0]
        pos += 4
        if pos + ln > len(data):
            break
        entry = data[pos:pos + ln].decode("utf-8", "replace")
        pos += ln
        if "=" in entry:
            k, v = entry.split("=", 1)
            out.setdefault(k.upper(), v)
    return out


def _be_len_str(data: bytes, pos: int) -> tuple[str, int]:
    if pos + 4 > len(data):
        return "", len(data)
    ln = int.from_bytes(data[pos:pos + 4], "big")
    pos += 4
    return data[pos:pos + ln].decode("utf-8", "replace"), pos + ln


def _flac_picture(block: bytes) -> Optional[tuple[str, bytes]]:
    if len(block) < 10:
        return None
    mime, pos = _be_len_str(block, 4)
    _, pos = _be_len_str(block, pos)
    pos += 16  # width / height / depth / colors
    if pos + 4 > len(block):
        return None
    ln = int.from_bytes(block[pos:pos + 4], "big")
    pos += 4
    blob = block[pos:pos + ln]
    ext = guess_image_ext(blob, mime)
    return (ext, blob) if ext and blob else None


def _flac(data: bytes) -> Optional[dict]:
    if data[:4] != b"fLaC":
        return None
    pos = 4
    meta = dict(EMPTY)
    while pos + 4 <= len(data):
        head = data[pos]
        typ, last = head & 0x7f, bool(head & 0x80)
        ln = int.from_bytes(data[pos + 1:pos + 4], "big")
        pos += 4
        if pos + ln > len(data):
            break
        block = data[pos:pos + ln]
        pos += ln
        if typ == 4:  # VORBIS_COMMENT
            comments = _vorbis_comments(block)
            meta["title"] = meta["title"] or _clean(comments.get("TITLE", ""))
            meta["artist"] = meta["artist"] or _clean(comments.get("ARTIST", ""))
        elif typ == 6 and not meta["cover"]:  # PICTURE
            meta["cover"] = _flac_picture(block)
        if last:
            break
    return meta if any(meta.values()) else None


def _ogg(data: bytes) -> Optional[dict]:
    if data[:4] != b"OggS":
        return None
    pos = 0
    meta = dict(EMPTY)
    for _ in range(8):
        if pos + 27 > len(data) or data[pos:pos + 4] != b"OggS":
            break
        nseg = data[pos + 26]
        segs = data[pos + 27:pos + 27 + nseg]
        body_start = pos + 27 + nseg
        body_len = sum(segs)
        body = data[body_start:body_start + body_len]
        if body.startswith(b"\x03vorbis") or body.startswith(b"OpusTags"):
            payload = body[7:] if body.startswith(b"\x03vorbis") else body[8:]
            comments = _vorbis_comments(payload)
            meta["title"] = _clean(comments.get("TITLE", ""))
            meta["artist"] = _clean(comments.get("ARTIST", ""))
            pic = comments.get("METADATA_BLOCK_PICTURE")
            if pic:
                try:
                    meta["cover"] = _flac_picture(base64.b64decode(pic))
                except Exception:
                    pass
            break
        pos = body_start + body_len
    return meta if any(meta.values()) else None


def _wav(data: bytes) -> Optional[dict]:
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return None
    pos = 12
    meta = dict(EMPTY)
    while pos + 8 <= len(data):
        typ = data[pos:pos + 4]
        size = struct.unpack("<I", data[pos + 4:pos + 8])[0]
        pos += 8
        if pos + size > len(data):
            break
        body = data[pos:pos + size]
        if typ == b"LIST" and body[:4] == b"INFO":
            fast, p = body[4:], 0
            while p + 8 <= len(fast):
                key = fast[p:p + 4]
                ln = struct.unpack("<I", fast[p + 4:p + 8])[0]
                p += 8
                if p + ln > len(fast):
                    break
                val = _clean(fast[p:p + ln].rstrip(b"\x00").decode("utf-8", "replace"))
                p += ln + (ln % 2)
                if key == b"INAM" and not meta["title"]:
                    meta["title"] = val
                elif key == b"IART" and not meta["artist"]:
                    meta["artist"] = val
        elif typ == b"id3 ":
            found = _id3v2(body)
            if found:
                for k in meta:
                    meta[k] = meta[k] or found[k]
        pos += size + (size % 2)
    return meta if any(meta.values()) else None


def read_audio_metadata_bytes(data: bytes, ext: str) -> dict:
    """返回 {"title": str|None, "artist": str|None, "cover": (ext, bytes)|None}。"""
    ext = ext.lower()
    parsers = {
        ".mp3": (_id3v2,),
        ".m4a": (_mp4, _id3v2),
        ".aac": (_mp4, _id3v2),
        ".flac": (_flac, _id3v2),
        ".ogg": (_ogg,),
        ".wav": (_wav, _id3v2),
    }
    meta = dict(EMPTY)
    for parse in parsers.get(ext, (_id3v2,)):
        try:
            found = parse(data)
        except Exception:
            found = None
        if found:
            for k in meta:
                meta[k] = meta[k] or found[k]
        if all(meta.values()):
            break
    return meta


def read_audio_metadata(path: Path) -> dict:
    """从磁盘文件读取音频标签。"""
    try:
        with open(path, "rb") as f:
            data = f.read(64 * 1024 * 1024)
    except OSError:
        return dict(EMPTY)
    return read_audio_metadata_bytes(data, path.suffix)
