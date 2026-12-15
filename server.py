"""硬剪的本機 HTTP 服務。僅監聽回送位址。"""
import json
import math
import os
import re
import secrets
import shutil
import sys
import tempfile
import threading
import time
import webbrowser
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

import engine
import join_clips
import render
import save_dialog


APP_DIR = Path(__file__).resolve().parent
ASSETS = {"index.html", "style.css", "editing.js", "crop-editor.js", "shape-canvas.js", "preview-zoom.js", "media-layers.js", "app.js", "favicon.svg"}
CHUNK = 1024 * 1024


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Studio(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, work):
        super().__init__(("127.0.0.1", 0), Handler)
        self.base = "/s/" + secrets.token_urlsafe(24) + "/"
        self.origin = f"http://127.0.0.1:{self.server_port}"
        self.work = work
        self.clips = {}
        self.jobs = {}
        self.lock = threading.RLock()
        self.choosing_destination = threading.Lock()
        self.stopping = threading.Event()
        self.active = 0
        self.last_seen = time.monotonic()
        self.ever_opened = False
        self.tabs = set()
        self.last_tab_closed = False
        self.workers = []

    @contextmanager
    def busy(self):
        with self.lock:
            self.active += 1
        try:
            yield
        finally:
            with self.lock:
                self.active -= 1
                self.last_seen = time.monotonic()

    def watch(self):
        while not self.stopping.wait(15):
            with self.lock:
                idle = time.monotonic() - self.last_seen
                # Background tabs may throttle timers for several minutes.
                timeout = 15 if self.last_tab_closed else (1800 if self.ever_opened else 300)
                if self.active or idle < timeout:
                    continue
            self.shutdown()
            return

    def clip(self, clip_id, kind="video"):
        if not isinstance(clip_id, str):
            raise RequestError(400, "素材識別碼無效。")
        with self.lock:
            clip = self.clips.get(clip_id)
        if clip is None or (kind and clip.get("kind", "video") != kind):
            raise RequestError(404, "找不到指定的素材，請重新匯入。")
        return clip

    def register_media(self, source, name, image=False):
        clip_id = source.parent.name
        if image:
            # The browser decodes still images (including EXIF orientation) to PNG.
            with source.open("rb") as stream:
                header = stream.read(24)
            if len(header) != 24 or header[:16] != bytes.fromhex("89504e470d0a1a0a0000000d49484452"):
                raise RequestError(400, "圖片格式無效，請重新選取圖片。")
            width, height = int.from_bytes(header[16:20], "big"), int.from_bytes(header[20:24], "big")
            if not width or not height:
                raise RequestError(400, "圖片尺寸無效。")
            info = {"width": width, "height": height, "duration": 0, "has_audio": False}
            mime = "image/png"
        else:
            info = engine.inspect_media(source)
            mime = direct_preview(info)
        kind = "image" if image else "video"
        clip = {**info, "source": source, "name": name, "lock": threading.Lock(), "mime": mime, "kind": kind}
        if not mime:
            self.proxy(clip)
        with self.lock:
            self.clips[clip_id] = clip
        return {
            "id": clip_id, "name": name, "kind": kind, "duration": info["duration"],
            "width": info["width"], "height": info["height"], "hasAudio": info["has_audio"],
            "previewUrl": ("original/" if mime else "preview/") + clip_id,
        }

    def proxy(self, clip):
        with clip["lock"]:
            path = clip["source"].with_name("preview.mp4")
            if not path.is_file():
                engine.encode(clip["source"], path, {
                    "start": 0, "end": clip["duration"], "rotation": 0,
                    "hflip": False, "vflip": False, "mute": False, "proxy": True,
                }, cancel_event=self.stopping)
            return path

    def choose_export(self, clip, settings):
        if not self.choosing_destination.acquire(blocking=False):
            raise RequestError(409, "已有儲存視窗開啟，請先選擇位置或取消。")
        try:
            with self.lock:
                if any(job["state"] == "running" for job in self.jobs.values()):
                    raise RequestError(409, "已有影片正在匯出，請等待完成或先取消。")
            default_name = Path(clip["name"]).stem[:140] + "_剪輯.mp4"
            target = save_dialog.choose_destination(default_name)
            if target is None:
                return {"cancelled": True}
            if self.stopping.is_set():
                raise RequestError(503, "硬剪正在關閉，請重新開啟後再匯出。")
            job_id = self.start_job(clip, settings, target)
            return {"job": job_id, "filename": target.path.name}
        finally:
            self.choosing_destination.release()

    def join_media(self, clip, settings, sequence, progress, cancel):
        directory = self.work / secrets.token_hex(12)
        directory.mkdir()
        try:
            main = clip["source"]
            unchanged = (settings["segments"] == [{"start": 0, "end": clip["duration"]}]
                         and settings["crop"]["ratio"] == "original" and "rect" not in settings["crop"]
                         and settings["volume"] == 1 and not any(settings[k] for k in
                         ("rotation", "hflip", "vflip", "mute", "fadeIn", "fadeOut", "captions", "shapes")))
            with tempfile.TemporaryDirectory(dir=directory) as scratch:
                if not unchanged:
                    main = Path(scratch) / "edited.mp4"
                    engine.encode(clip["source"], main, {**settings, "resolution": "original", "quality": "high"},
                                  lambda p: progress(p * .4), cancel)
                destination = directory / "joined.mp4"
                sources = [main if item is clip else item["source"] for item in sequence]
                weight = 0 if unchanged else .4
                join_clips.join_clips(sources, engine.inspect_media(main), destination,
                                      lambda p: progress(weight + p * (1 - weight)), cancel)
            if cancel.is_set() or self.stopping.is_set():
                raise engine.EncodeCancelled()
            return self.register_media(destination, Path(clip["name"]).stem[:130] + "_拼接.mp4")
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise

    def start_job(self, clip, settings, target=None, sequence=None):
        job_id = secrets.token_hex(12)
        job = {
            "state": "running", "progress": 0.0, "cancel": threading.Event(),
            "filename": target.path.name if target else "拼接影片",
        }

        def progress(fraction):
            with self.lock:
                job["progress"] = min(0.999, max(job["progress"], fraction))

        def render():
            with self.busy():
                try:
                    if sequence is not None:
                        result = self.join_media(clip, settings, sequence, progress, job["cancel"])
                        with self.lock:
                            job.update(state="done", progress=1.0, media=result)
                        return
                    # Encode on the destination drive so saving a large video is a rename.
                    with tempfile.TemporaryDirectory(prefix=".yingjian-", dir=target.path.parent) as scratch:
                        encoded = Path(scratch) / "video.mp4"
                        engine.encode(clip["source"], encoded, settings, progress, job["cancel"])
                        file_size = encoded.stat().st_size
                        with self.lock:
                            if job["cancel"].is_set() or self.stopping.is_set():
                                raise engine.EncodeCancelled()
                            save_dialog.save_video(encoded, target)
                            job.update(state="done", progress=1.0, savedPath=str(target.path), sizeBytes=file_size)
                except engine.EncodeCancelled:
                    with self.lock:
                        job["state"] = "cancelled"
                except Exception as error:
                    message = str(error) or "影片匯出失敗。"
                    if isinstance(error, PermissionError):
                        message = "無法寫入所選位置。請關閉占用目標檔案的程式，或選擇其他資料夾。"
                    with self.lock:
                        if job["state"] != "done":
                            job.update(state="error", error=message)

        with self.lock:
            self.jobs[job_id] = job
            thread = threading.Thread(target=render, daemon=True)
            self.workers = [t for t in self.workers if t.is_alive()]
            self.workers.append(thread)
            thread.start()
        return job_id


def direct_preview(info):
    audio = info.get("audio_codec")
    video = info["video_codec"]
    formats = set(info["format"].split(","))
    if formats & {"mp4", "mov"} and video == "h264" and audio in (None, "aac", "mp3"):
        if info.get("pix_fmt") in (None, "yuv420p", "yuvj420p"):
            return "video/mp4"
    if "webm" in formats and video in ("vp8", "vp9") and audio in (None, "opus", "vorbis"):
        return "video/webm"
    return None


def number(value, label, low, high):
    try:
        if isinstance(value, bool):
            raise ValueError
        result = float(value)
        if not math.isfinite(result) or not low <= result <= high:
            raise ValueError
        return result
    except (TypeError, ValueError, OverflowError):
        raise RequestError(400, f"請確認{label}的數值與範圍。") from None


def time_range(record, duration, label):
    if not isinstance(record, dict):
        raise RequestError(400, f"無法讀取{label}。")
    start = number(record.get("start"), label + "起點", 0, duration)
    end = min(number(record.get("end"), label + "終點", 0, duration + 0.001), duration)
    if start >= end:
        raise RequestError(400, f"{label}的終點必須晚於起點。")
    return {"start": start, "end": end}


def enum_value(value, choices, label):
    if value not in choices:
        raise RequestError(400, f"無法辨識{label}。")
    return value


def shape_settings(record, duration, resolve=None):
    shape = time_range(record, duration, "圖層顯示時間")
    shape["type"] = enum_value(record.get("type"), ("rect", "ellipse", "triangle", "grid", "polygon", "image", "video"), "圖層類型")
    if shape["type"] in ("image", "video"):
        if not resolve:
            raise RequestError(400, "無法讀取圖層素材。")
        asset = resolve(record.get("assetId"), shape["type"])
        shape.update(source=asset["source"], media=asset, assetId=record["assetId"])
        if shape["type"] == "video":
            shape["end"] = min(shape["end"], shape["start"] + asset["duration"])
    color = record.get("fill", "#FFFFFF" if "assetId" in shape else None)
    if not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
        raise RequestError(400, "請為圖形選擇有效的顏色。")
    shape["fill"] = color
    shape["opacity"] = number(record.get("opacity", 1), "圖層不透明度", 0, 1)
    shape["angle"] = number(record.get("angle", 0), "圖層旋轉角度", -math.inf, math.inf) % 360
    for origin, size in (("x", "width"), ("y", "height")):
        position = number(record.get(origin), "圖形位置", 0, 1)
        extent = number(record.get(size), "圖形大小", 0, 1)
        if extent <= 0 or position >= 1 or position + extent > 1 + 1e-9:
            raise RequestError(400, "圖形必須位於畫面內，且寬高都要大於零。")
        shape[origin] = position
        shape[size] = min(extent, 1 - position)
    if shape["type"] == "grid":
        for key in ("rows", "cols"):
            count = number(record.get(key, 3), "方格行列數", 2, 20)
            if not count.is_integer():
                raise RequestError(400, "方格的行列數必須是整數。")
            shape[key] = int(count)
    if shape["type"] == "polygon":
        points = record.get("points")
        if not isinstance(points, list) or len(points) < 3 or not all(isinstance(p, dict) for p in points):
            raise RequestError(400, "自訂圖形至少需要三個頂點。")
        shape["points"] = [
            {axis: number(point.get(axis), "圖形頂點", 0, 1) for axis in ("x", "y")}
            for point in points
        ]
        vertices = shape["points"]
        first = vertices[0]
        second = next((point for point in vertices if point != first), first)
        dx, dy = second["x"] - first["x"], second["y"] - first["y"]
        if not any(dx * (p["y"] - first["y"]) != dy * (p["x"] - first["x"]) for p in vertices):
            raise RequestError(400, "自訂圖形至少需要三個不共線的頂點。")
    return shape


def export_settings(data, duration, resolve=None):
    source_ranges = data.get("segments", [data])
    if not isinstance(source_ranges, list) or not source_ranges:
        raise RequestError(400, "請至少保留一個影片片段。")
    segments = [time_range(row, duration, "片段") for row in source_ranges]
    for previous, current in zip(segments, segments[1:]):
        if current["start"] < previous["end"]:
            raise RequestError(400, "請依來源順序排列片段，並確認起訖時間沒有重疊。")
    length = math.fsum(row["end"] - row["start"] for row in segments)
    rotation = data.get("rotation", 0)
    if isinstance(rotation, bool) or rotation not in (0, 90, 180, 270):
        raise RequestError(400, "無法辨識旋轉角度。")
    settings = {"segments": segments, "start": segments[0]["start"], "end": segments[-1]["end"], "rotation": rotation}
    for key in ("hflip", "vflip", "mute"):
        settings[key] = data.get(key, False)
        if not isinstance(settings[key], bool):
            raise RequestError(400, "無法辨識編輯設定。")
    crop = data.get("crop", {})
    if not isinstance(crop, dict):
        raise RequestError(400, "無法讀取畫面裁切設定。")
    settings["crop"] = {
        "ratio": enum_value(crop.get("ratio", "original"), ("original", "free", "16:9", "9:16", "1:1", "4:3"), "畫面比例"),
        "x": number(crop.get("x", 0.5), "水平取景位置", 0, 1),
        "y": number(crop.get("y", 0.5), "垂直取景位置", 0, 1),
    }
    if crop.get("rect") is not None:
        try:
            settings["crop"]["rect"] = render.normalize_crop_rect(crop["rect"])
        except ValueError as error:
            raise RequestError(400, str(error)) from error
    settings["volume"] = number(data.get("volume", 1), "音量", 0, 2)
    for key, label in (("fadeIn", "淡入秒數"), ("fadeOut", "淡出秒數")):
        settings[key] = min(length, number(data.get(key, 0), label, 0, length + 0.001))
    settings["resolution"] = enum_value(data.get("resolution", "original"), ("original", "1080p", "720p", "480p"), "輸出尺寸")
    settings["quality"] = enum_value(data.get("quality", "high"), ("high", "standard", "compact"), "輸出畫質")

    captions = data.get("captions", [])
    if not isinstance(captions, list):
        raise RequestError(400, "無法讀取字幕與標題。")
    entries = []
    for caption in captions:
        entry = time_range(caption, length, "文字顯示時間")
        entry["kind"] = enum_value(caption.get("kind"), ("subtitle", "title"), "文字類型")
        message = caption.get("text")
        if not isinstance(message, str) or not message.strip() or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", message):
            raise RequestError(400, "請輸入有效的字幕或標題文字。")
        entry["text"] = message.replace("\r\n", "\n").replace("\r", "\n")
        entries.append(entry)
    last_end = {}
    for entry in sorted(entries, key=lambda row: row["start"]):
        kind = entry["kind"]
        if entry["start"] < last_end.get(kind, 0):
            raise RequestError(400, "同一類型的文字不能在相同時間重疊。")
        last_end[kind] = entry["end"]
    settings["captions"] = entries
    shapes = data.get("shapes", [])
    if not isinstance(shapes, list):
        raise RequestError(400, "無法讀取圖形。")
    settings["shapes"] = [shape_settings(shape, length, resolve) for shape in shapes]
    return settings


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, data, status=200):
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        super().end_headers()

    def send_file(self, path, mime):
        with path.open("rb") as stream:
            size = os.fstat(stream.fileno()).st_size
            header = self.headers.get("Range")
            start, end = 0, size - 1
            if header:
                match = re.fullmatch(r"bytes=(\d{0,20})-(\d{0,20})", header)
                if match and any(match.groups()):
                    first, last = match.groups()
                    if first:
                        start = int(first)
                        end = min(end, int(last)) if last else end
                    else:
                        start = max(0, size - int(last))
                else:
                    start = size
                if start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
            self.send_response(206 if header else 200)
            self.send_header("Content-Type", mime)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(end - start + 1))
            if header:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if self.command == "HEAD":
                return
            stream.seek(start)
            remaining = end - start + 1
            while remaining:
                block = stream.read(min(CHUNK, remaining))
                if not block:
                    break
                self.wfile.write(block)
                remaining -= len(block)

    def content_length(self):
        try:
            value = int(self.headers.get("Content-Length", ""))
            if value < 0:
                raise ValueError
            return value
        except ValueError:
            raise RequestError(411, "讀不到檔案長度，請重新選擇影片。") from None

    def import_clip(self, image=False):
        studio = self.server
        size = self.content_length()
        if not size:
            raise RequestError(400, "這個檔案是空的，請選擇其他影片。")
        if size >= shutil.disk_usage(studio.work).free:
            raise RequestError(507, "暫存磁碟空間不足，請先釋放空間。")
        name = Path(unquote(self.headers.get("X-Filename", "影片"))).name or "影片"
        name = "".join(c for c in name if ord(c) >= 32)
        clip_id = secrets.token_hex(12)
        directory = studio.work / clip_id
        directory.mkdir()
        try:
            source = directory / ("original.png" if image else "original")
            with source.open("xb") as target:
                remaining = size
                while remaining:
                    block = self.rfile.read(min(CHUNK, remaining))
                    if not block:
                        raise RequestError(400, "影片匯入中斷，請重試。")
                    target.write(block)
                    remaining -= len(block)
            return studio.register_media(source, name, image)
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise

    def dispatch(self):
        studio = self.server
        if self.headers.get("Host") != studio.origin.removeprefix("http://"):
            raise RequestError(403, "此工具僅接受本機連線。")
        if self.headers.get("Origin") not in (None, studio.origin):
            raise RequestError(403, "請從硬剪操作。")
        path = urlsplit(self.path).path
        if not path.startswith(studio.base):
            raise RequestError(404, "請從啟動器開啟硬剪。")
        route = path[len(studio.base):]
        get = self.command in ("HEAD", "GET")
        if get and (not route or route in ASSETS):
            asset = APP_DIR / (route or "index.html")
            if asset.is_file():
                mime = {".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml"}[asset.suffix]
                return self.send_file(asset, mime + "; charset=utf-8")
        tab_event = re.fullmatch(r"api/(ping|leave)/([a-zA-Z0-9-]{8,64})", route)
        if tab_event and ((tab_event[1] == "ping") == get):
            with studio.lock:
                if get:
                    studio.tabs.add(tab_event[2])
                    studio.last_tab_closed = False
                else:
                    studio.tabs.discard(tab_event[2])
                    studio.last_tab_closed = not studio.tabs
            return self.reply({"ok": True})
        if not get and route in ("api/import", "api/image"):
            return self.reply(self.import_clip(image=route == "api/image"))
        if not get and route in ("api/export", "api/join"):
            length = self.content_length()
            if length > 4 * 1024 * 1024:
                raise RequestError(400, "編輯設定超過可讀取的大小。")
            try:
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict) or not isinstance(data.get("id"), str):
                    raise ValueError
            except (ValueError, UnicodeError):
                raise RequestError(400, "無法讀取編輯設定。") from None
            clip = studio.clip(data["id"])
            settings = export_settings(data, clip["duration"], studio.clip)
            if route == "api/join":
                order = data.get("order")
                if not isinstance(order, list) or len(order) < 2 or order.count(data["id"]) != 1:
                    raise RequestError(400, "請保留主影片並加入要拼接的影片。")
                sequence = [studio.clip(key) for key in order]
                with studio.lock:
                    if studio.choosing_destination.locked() or any(job["state"] == "running" for job in studio.jobs.values()):
                        raise RequestError(409, "已有影片正在處理，請稍候再試。")
                    job_id = studio.start_job(clip, settings, sequence=sequence)
                return self.reply({"job": job_id}, 202)
            result = studio.choose_export(clip, settings)
            return self.reply(result, 202 if "job" in result else 200)
        match = re.fullmatch(r"api/preview/([a-f0-9]{24})", route)
        if not get and match:
            clip = studio.clip(match[1])
            studio.proxy(clip)
            return self.reply({"previewUrl": "preview/" + match[1]})
        match = re.fullmatch(r"(original|preview)/([a-f0-9]{24})", route)
        if get and match:
            clip = studio.clip(match[2], None if match[1] == "original" else "video")
            if match[1] == "original" and clip["mime"]:
                return self.send_file(clip["source"], clip["mime"])
            if match[1] == "preview":
                return self.send_file(studio.proxy(clip), "video/mp4")
        match = re.fullmatch(r"api/jobs/([a-f0-9]{24})(/cancel)?", route)
        if match and ((get and not match[2]) or (not get and match[2])):
            with studio.lock:
                job = studio.jobs.get(match[1])
                if job is None:
                    raise RequestError(404, "找不到這次匯出，請重新匯出。")
                if not get and job["state"] == "running":
                    job["cancel"].set()
                public = {k: job[k] for k in ("state", "progress", "filename", "savedPath", "sizeBytes", "error", "media") if k in job}
            return self.reply(public)
        raise RequestError(404, "找不到此項目。")

    def handle_request(self):
        try:
            if urlsplit(self.path).path.startswith(self.server.base):
                with self.server.lock:
                    self.server.ever_opened = True
            with self.server.busy():
                self.dispatch()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass  # Seeking a video interrupts the preceding range request.
        except RequestError as error:
            self.reply({"error": str(error)}, error.status)
        except (ValueError, RuntimeError) as error:
            self.reply({"error": str(error)}, 422)
        except OSError:
            self.reply({"error": "無法讀寫影片。請確認暫存磁碟空間是否足夠。"}, 507)

    do_GET = do_HEAD = do_POST = handle_request


def main():
    with tempfile.TemporaryDirectory(prefix="yingjian-") as work:
        with Studio(Path(work)) as studio:
            url = studio.origin + studio.base
            print("硬剪已啟動。請保留這個視窗，結束時按 Ctrl+C。", flush=True)
            print(url, flush=True)
            if "--no-browser" not in sys.argv:
                webbrowser.open(url)
            threading.Thread(target=studio.watch, daemon=True).start()
            try:
                studio.serve_forever()
            except KeyboardInterrupt:
                pass
            finally:
                studio.stopping.set()
                with studio.lock:
                    for job in studio.jobs.values():
                        job["cancel"].set()
                for worker in studio.workers:
                    worker.join(timeout=10)


if __name__ == "__main__":
    main()
