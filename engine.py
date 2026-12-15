"""Local FFmpeg operations used by the editor's HTTP server."""

import os
from pathlib import Path
import queue
import re
import subprocess
import tempfile
import threading

import render


FFMPEG = Path(__file__).resolve().parent / "bin" / "ffmpeg.exe"
INPUT_OPTIONS = [
    "-protocol_whitelist", "file",
    "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,mpegvideo,flv,asf,ogg",
]
IMAGE_OPTIONS = [
    "-protocol_whitelist", "file",
    "-format_whitelist", "png_pipe,jpeg_pipe,webp_pipe",
]
HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)
STREAM = re.compile(r"^\s*Stream #0:(\d+)(?:\[[^\]]*\])?(?:\([^)]*\))?: (\w+): (.*)$", re.M)
VIDEO = re.compile(r",\s*([a-z][a-z0-9_]+)(?:\([^)]*\))?,\s*(\d+)x(\d+)\b")


class EncodeCancelled(RuntimeError):
    pass


def inspect_media(path):
    """Read container/stream metadata. Width and height use square display pixels."""
    path = Path(path).resolve(strict=True)
    try:
        result = subprocess.run(
            [str(FFMPEG), "-hide_banner", "-nostdin", *INPUT_OPTIONS, "-i", str(path)],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=45, creationflags=HIDDEN,
        )
    except subprocess.TimeoutExpired as exc:
        raise ValueError("讀取影片資訊逾時，請確認影片可以正常播放。") from exc
    info = result.stderr.decode("utf-8", errors="replace")
    duration = re.search(r"^\s*Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", info, re.M)
    container = re.search(r"^Input #0, (.+?), from ", info, re.M)
    streams = list(STREAM.finditer(info))
    picture = next((s for s in streams if s[2] == "Video" and "(attached pic)" not in s[3]), None)
    if not (duration and container and picture):
        raise ValueError("無法讀取影片，請選擇具有視訊軌的 MP4、MOV、WebM 或其他支援的影片。")
    dimensions = VIDEO.search(picture[3])
    if not dimensions:
        raise ValueError("無法辨識影片的畫面尺寸或像素格式。")

    hours, minutes, seconds = duration.groups()
    length = float(hours) * 3600 + float(minutes) * 60 + float(seconds)
    pix_fmt, raw_width, raw_height = dimensions.groups()
    width, height = int(raw_width), int(raw_height)
    if length <= 0 or width <= 0 or height <= 0:
        raise ValueError("影片的長度或尺寸無效。")
    sar = re.search(r"\bSAR (\d+):(\d+)", picture[3])
    if sar and int(sar[1]) > 0 and int(sar[2]) > 0:
        width = max(1, round(width * int(sar[1]) / int(sar[2])))
    next_stream = next((s for s in streams if s.start() > picture.start()), None)
    details = info[picture.end(): next_stream.start() if next_stream else None]
    orientation = re.search(r"displaymatrix: rotation of ([-\d.]+) degrees", details)
    # FFmpeg describes the matrix in counterclockwise degrees.
    rotation = round(-float(orientation[1])) % 360 if orientation else 0
    if rotation in (90, 270):
        width, height = height, width
    audio = next((s for s in streams if s[2] == "Audio"), None)
    return {
        "duration": length, "format": container[1], "width": width, "height": height,
        "rotation": rotation, "pix_fmt": pix_fmt, "video_codec": picture[3].split()[0].rstrip(","),
        "audio_codec": audio[3].split()[0].rstrip(",") if audio else None, "has_audio": bool(audio),
        "video_stream": int(picture[1]),
    }


def _check_cancel(event):
    if event is not None and event.is_set():
        raise EncodeCancelled("已取消轉檔。")


def _watch(process, duration, callback, cancel_event):
    # A stalled decoder can go silent. Drain stdout separately so Cancel stays responsive.
    updates = queue.Queue()
    frames_written = 0

    def read_progress():
        nonlocal frames_written
        try:
            for line in process.stdout:
                if line.startswith(b"frame="):
                    number = line.partition(b"=")[2].strip()
                    if number.isdigit():
                        frames_written = int(number)
                elif line.startswith(b"out_time_us="):
                    try:
                        updates.put(int(line.partition(b"=")[2]) / 1_000_000)
                    except ValueError:
                        pass
        finally:
            updates.put(None)

    reader = threading.Thread(target=read_progress, daemon=True)
    reader.start()
    try:
        while True:
            _check_cancel(cancel_event)
            try:
                seconds = updates.get(timeout=0.15)
            except queue.Empty:
                continue
            if seconds is None:
                break
            if callback:
                callback(max(0, min(0.99, seconds / duration)))
    except BaseException:
        if process.poll() is None:
            process.kill()
        raise
    finally:
        process.wait()
        reader.join()
    return frames_written


def _run(options, cwd, duration, progress, cancel):
    args = [str(FFMPEG), "-hide_banner", "-nostdin", "-nostats", "-v", "error", "-y",
            "-progress", "pipe:1", *options]
    with tempfile.TemporaryFile() as errors:
        with subprocess.Popen(args, cwd=cwd, stdout=subprocess.PIPE, stderr=errors, creationflags=HIDDEN) as process:
            frames = _watch(process, duration, progress, cancel)
        _check_cancel(cancel)
        if process.returncode:
            errors.seek(max(0, errors.tell() - 1800))
            details = errors.read().decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"影片轉檔失敗。{details}")
        return frames


def _video_options(work, source, media, settings, offset, length):
    """Prepare visible overlays on this cut, using the assembled movie's clock."""
    main = [*INPUT_OPTIONS, "-i", str(source)]
    stream = f"0:{media['video_stream']}"
    filters, width, height = render.video_filters(media, settings)
    graph = []
    inputs = []
    drawings = []
    previous = "base"
    input_index = 0
    for layer in settings.get("shapes", []):
        if layer["type"] not in ("image", "video"):
            drawings.append(layer)
            continue

        start = max(0, layer["start"] - offset)
        end = min(length, layer["end"] - offset)
        if layer["type"] == "video":
            end = min(end, layer["start"] + layer["media"]["duration"] - offset)
        if end <= start or layer["opacity"] <= 0:
            continue

        input_index += 1
        if layer["type"] == "video":
            # A cut in the main source must not restart the inset video.
            elapsed = max(0, offset - layer["start"])
            inputs.extend(["-ss", f"{elapsed:.6f}", "-t", f"{end - start:.6f}", *INPUT_OPTIONS])
            video_stream = layer["media"]["video_stream"]
        else:
            inputs.extend(IMAGE_OPTIONS)
            video_stream = "v:0"
        inputs.extend(["-i", str(layer["source"])])
        foreground, blend = render.overlay_filters(
            layer, width, height, start, end, full_range=media["pix_fmt"].startswith("yuvj"),
        )
        graph.append(f"[{input_index}:{video_stream}]{foreground}[layer{input_index}]")
        graph.append(f"[{previous}][layer{input_index}]{blend}[mix{input_index}]")
        previous = f"mix{input_index}"

    captions = render.write_captions(
        work / "captions.ass", settings.get("captions", []), offset, length, width, height, shapes=drawings,
    )
    subtitles = "subtitles=captions.ass:wrap_unicode=1"
    if not inputs:
        if captions:
            filters.append(subtitles)
        return [*main, "-map", stream, "-vf", ",".join(filters)]

    # FFmpeg can copy the phone's display matrix to a complex graph's output
    # after autorotation. Bake it into the pixels exactly once.
    if media["rotation"] in (90, 180, 270):
        main[:0] = [f"-display_rotation:{media['video_stream']}", "0"]
        filters[:0] = render.ROTATIONS[media["rotation"]]
    graph.insert(0, f"[{stream}]" + ",".join(filters) + "[base]")
    if captions:
        graph.append(f"[{previous}]{subtitles}[captioned]")
        previous = "captioned"
    # Keep filter expressions out of the Windows command line, which has a
    # fixed length. Only trusted labels and numeric parameters enter the graph.
    (work / "overlays.txt").write_text(";\n".join(graph), encoding="ascii")
    return [*main, *inputs, "-/filter_complex", "overlays.txt", "-map", f"[{previous}]"]


def encode(source, destination, settings, on_progress=None, cancel_event=None):
    """Render kept intervals and publish one finished MP4 atomically."""
    source = Path(source).resolve(strict=True)
    destination = Path(destination).resolve()
    if source == destination or (destination.exists() and source.samefile(destination)):
        raise ValueError("請將匯出影片儲存為另一個檔案。")
    _check_cancel(cancel_event)
    media = inspect_media(source)
    ranges = render.segments_for(settings, media["duration"])
    duration = sum(end - start for start, end in ranges)
    multi = len(ranges) > 1
    has_audio = media["has_audio"] and not settings.get("mute")
    proxy = settings.get("proxy", False)
    quality = settings.get("quality", "high")
    crf = {"high": "18", "standard": "22", "compact": "28"}[quality]
    audio_effects = render.audio_filters(settings, duration)
    audio_codec = ["-c:a", "aac", "-b:a", "112k" if quality == "compact" else "160k", "-ac", "2"]
    final_options = ["-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart"]
    picture_weight = 0.94 if multi else 1.0

    with tempfile.TemporaryDirectory(prefix=".encode-", dir=destination.parent) as directory:
        work = Path(directory)
        output = work / "finished.mp4"
        offset = 0.0
        playlist = ["ffconcat version 1.0"]
        for index, (start, end) in enumerate(ranges):
            _check_cancel(cancel_event)
            length = end - start
            options = [
                "-ss", f"{start:.6f}",
                *_video_options(work, source, media, settings, offset, length),
                "-t", f"{length:.6f}",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-fps_mode", "vfr", "-preset",
                "ultrafast" if proxy else "veryfast", "-crf", "25" if proxy else crf,
            ]
            if has_audio:
                # first_pts pads leading silence, apad covers any tail beyond
                # the source audio track. PCM avoids AAC priming at every cut.
                audio = ["aresample=48000:async=1:first_pts=0", f"apad=whole_dur={length:.6f}"]
                if not multi:
                    audio.extend(audio_effects)
                options += ["-map", "0:a:0", "-af", ",".join(audio)]
                options += ["-c:a", "pcm_s16le", "-ac", "2"] if multi else audio_codec
            else:
                options.append("-an")
            if multi:
                name = f"clip-{index}.mov"
                # Each clip is independently seekable, with no B-frame DTS
                # crossing a cut when we copy the finished video streams.
                options += ["-bf", "0", "-video_track_timescale", "90000", "-map_metadata", "-1",
                            "-map_chapters", "-1", name]
                playlist += [f"file {name}", f"duration {length:.6f}"]
            else:
                options += [*final_options, str(output)]

            def report(part):
                if on_progress:
                    on_progress(picture_weight * (offset + part * length) / duration)

            frames = _run(options, work, length, report, cancel_event)
            if frames == 0:
                raise ValueError(
                    f"片段 {start:.3f} 至 {end:.3f} 秒沒有可輸出的畫格。"
                    "請將起點往前移，或延長該片段後再匯出。"
                )
            offset += length

        if multi:
            (work / "clips.ffconcat").write_text("\n".join(playlist) + "\n", encoding="ascii")
            join = ["-f", "concat", "-safe", "1", "-protocol_whitelist", "file", "-i", "clips.ffconcat",
                    "-t", f"{duration:.6f}", "-map", "0:v:0", "-c:v", "copy"]
            if has_audio:
                join += ["-map", "0:a:0", "-af", ",".join(["aresample=48000:async=1:first_pts=0", *audio_effects]), *audio_codec]
            else:
                join.append("-an")

            def report_join(part):
                if on_progress:
                    on_progress(picture_weight + (1 - picture_weight) * part)

            _run([*join, *final_options, str(output)], work, duration, report_join, cancel_event)
        inspect_media(output)
        _check_cancel(cancel_event)
        os.replace(output, destination)
        if on_progress:
            on_progress(1.0)
