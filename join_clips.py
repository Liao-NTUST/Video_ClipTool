"""Join rendered clips in the requested order into a new editable MP4."""

import os
from pathlib import Path
import tempfile

import engine


ORIENTATION = {90: "transpose=clock,", 180: "hflip,vflip,", 270: "transpose=cclock,"}


def _filters(clips, width, height, audio):
    filters = []
    inputs = []
    for i, info in enumerate(clips):
        # inspect_media already accounts for the display matrix and pixel aspect ratio.
        scale = min(width / info["width"], height / info["height"])
        w = max(2, round(info["width"] * scale / 2) * 2)
        h = max(2, round(info["height"] * scale / 2) * 2)
        orient = ORIENTATION.get(info["rotation"], "")
        filters.append(
            f"[{i}:{info['video_stream']}]{orient}setpts=PTS-STARTPTS,scale={w}:{h},setsar=1,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p[v{i}]"
        )
        inputs.append(f"[v{i}]")
        if audio:
            length = info["duration"]
            if info["has_audio"]:
                source = f"[{i}:a:0]aresample=48000:async=1:first_pts=0,apad=whole_dur={length:.6f}"
            else:
                source = "anullsrc=sample_rate=48000:channel_layout=stereo"
            filters.append(
                f"{source},aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"atrim=duration={length:.6f},asetpts=PTS-STARTPTS[a{i}]"
            )
            inputs.append(f"[a{i}]")
    outputs = "[video][audio]" if audio else "[video]"
    filters.append("".join(inputs) + f"concat=n={len(clips)}:v=1:a={int(audio)}{outputs}")
    return ";\n".join(filters)


def join_clips(paths, main_info, destination, on_progress=None, cancel_event=None):
    """Join paths (including the edited main clip) at the main clip's display size."""
    engine._check_cancel(cancel_event)
    sources = [Path(path).resolve(strict=True) for path in paths]
    if len(sources) < 2:
        raise ValueError("請至少選擇兩段影片再拼接。")
    destination = Path(destination).resolve()
    if destination in sources or (destination.exists() and any(destination.samefile(p) for p in sources)):
        raise ValueError("拼接結果不可覆蓋原始影片。")
    width = max(2, main_info["width"] // 2 * 2)
    height = max(2, main_info["height"] // 2 * 2)
    metadata = {}
    options = ["-xerror", "-filter_complex_threads", "2"]
    for source in sources:
        engine._check_cancel(cancel_event)
        if source not in metadata:
            metadata[source] = engine.inspect_media(source)
        options += [*engine.INPUT_OPTIONS, "-threads", "2"]
        # FFmpeg 7.1 can copy the first input's display matrix onto the entire
        # concatenation. Bake each phone clip's orientation into its own pixels.
        if metadata[source]["rotation"] in ORIENTATION:
            options += ["-display_rotation:v", "0"]
        options += ["-i", str(source)]
    clips = [metadata[p] for p in sources]
    duration = sum(clip["duration"] for clip in clips)
    audio = any(clip["has_audio"] for clip in clips)

    with tempfile.TemporaryDirectory(prefix=".join-", dir=destination.parent) as directory:
        work = Path(directory)
        output = work / "joined.mp4"
        # Avoid the Windows command line length limit for long filter graphs.
        (work / "join.txt").write_text(_filters(clips, width, height, audio), encoding="ascii")
        options += [
            "-/filter_complex", "join.txt", "-map", "[video]", "-c:v", "libx264",
            "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
            # A common time base preserves each segment's own frame cadence.
            "-fps_mode", "vfr", "-enc_time_base:v", "1:90000", "-video_track_timescale", "90000",
            # Keep packet order equal to display order. After mixed-rate concat
            # the final frame has no next timestamp to give it a duration.
            "-bf", "0", "-bsf:v",
            f"setts=duration='if(gt(NEXT_PTS,PTS),NEXT_PTS-PTS,max(1,{duration:.6f}/TB-PTS))'",
        ]
        if audio:
            options += ["-map", "[audio]", "-c:a", "aac", "-b:a", "160k"]
        else:
            options.append("-an")
        options += ["-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", str(output)]
        engine._check_cancel(cancel_event)
        frames = engine._run(options, work, duration, on_progress, cancel_event)
        if not frames:
            raise ValueError("沒有可供拼接的影片畫格。")
        engine.inspect_media(output)
        engine._check_cancel(cancel_event)
        os.replace(output, destination)
        if on_progress:
            on_progress(1.0)
    return destination
