#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse


ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "static"
DATA_DIR = ROOT / "data"
UPLOADS_DIR = ROOT / "media" / "uploads"
EXPORTS_DIR = ROOT / "media" / "exports"
THUMBNAILS_DIR = ROOT / "media" / "thumbnails"
WAVEFORMS_DIR = ROOT / "media" / "waveforms"
LIBRARY_FILE = DATA_DIR / "library.json"

CHUNK_SIZE = 1024 * 1024
MAX_IMPORT_BYTES = 25 * 1024 * 1024 * 1024
DEFAULT_IMAGE_DURATION = 5.0
WAVEFORM_MIN_WIDTH = 600
WAVEFORM_MAX_WIDTH = 24000
WAVEFORM_HEIGHT = 140
WAVEFORM_CACHE_VERSION = 2

JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def ensure_dirs() -> None:
    for directory in (STATIC_DIR, DATA_DIR, UPLOADS_DIR, EXPORTS_DIR, THUMBNAILS_DIR, WAVEFORMS_DIR):
        directory.mkdir(parents=True, exist_ok=True)


def safe_filename(name: str, fallback: str = "video.mp4") -> str:
    name = Path(unquote(name or "")).name.strip()
    if not name:
        name = fallback
    name = re.sub(r"[^A-Za-z0-9._ -]+", "_", name)
    name = re.sub(r"\s+", " ", name).strip(" .")
    if not name:
        name = fallback
    return name[:120]


def guessed_mime_type(name: str) -> str:
    return (mimetypes.guess_type(name)[0] or "").lower()


def is_image_media(name: str, content_type: str = "") -> bool:
    header_type = content_type.split(";", 1)[0].strip().lower()
    return header_type.startswith("image/") or guessed_mime_type(name).startswith("image/")


def source_is_image(source: dict) -> bool:
    if source.get("metadata", {}).get("mediaType") == "image":
        return True
    for key in ("originalName", "storedName", "url", "path"):
        if is_image_media(str(source.get(key, ""))):
            return True
    return False


def load_library() -> dict:
    ensure_dirs()
    if not LIBRARY_FILE.exists():
        return {"sources": []}
    try:
        with LIBRARY_FILE.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {"sources": []}
    if not isinstance(data, dict) or not isinstance(data.get("sources"), list):
        return {"sources": []}
    return data


def save_library(data: dict) -> None:
    ensure_dirs()
    tmp = LIBRARY_FILE.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2, ensure_ascii=False)
    tmp.replace(LIBRARY_FILE)


def find_source(source_id: str) -> dict | None:
    for source in load_library().get("sources", []):
        if source.get("id") == source_id:
            path = Path(source.get("path", ""))
            if path.exists() and path.is_file():
                return source
    return None


def remove_source(source_id: str, delete_file: bool = False) -> bool:
    library = load_library()
    removed = None
    kept = []
    for source in library.get("sources", []):
        if source.get("id") == source_id:
            removed = source
        else:
            kept.append(source)
    if not removed:
        return False
    save_library({"sources": kept})
    if delete_file:
        try:
            path = Path(removed.get("path", ""))
            if path.is_file() and path.parent == UPLOADS_DIR:
                path.unlink(missing_ok=True)
        except OSError:
            pass
    return True


def clear_library(delete_files: bool = False) -> int:
    library = load_library()
    sources = library.get("sources", [])
    if delete_files:
        for source in sources:
            try:
                path = Path(source.get("path", ""))
                if path.is_file() and path.parent == UPLOADS_DIR:
                    path.unlink(missing_ok=True)
            except OSError:
                pass
    save_library({"sources": []})
    return len(sources)


def ffmpeg_binary(name: str) -> str:
    binary = shutil.which(name)
    if not binary:
        raise RuntimeError(f"No encuentro `{name}` en el sistema.")
    return binary


def run_json_command(args: list[str]) -> dict:
    result = subprocess.run(args, text=True, capture_output=True, check=False)
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip()
        raise RuntimeError(detail or f"El comando fallo: {' '.join(args)}")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError("ffprobe devolvio JSON invalido.") from exc


def parse_fps(value: str | None) -> float | None:
    if not value or value == "0/0":
        return None
    if "/" in value:
        numerator, denominator = value.split("/", 1)
        try:
            denominator_float = float(denominator)
            if denominator_float == 0:
                return None
            return float(numerator) / denominator_float
        except ValueError:
            return None
    try:
        return float(value)
    except ValueError:
        return None


def probe_video(path: Path) -> dict:
    data = run_json_command(
        [
            ffmpeg_binary("ffprobe"),
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ]
    )
    streams = data.get("streams", [])
    video_stream = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    audio_streams = [stream for stream in streams if stream.get("codec_type") == "audio"]
    if not video_stream:
        raise RuntimeError("El archivo importado no contiene una pista de video.")

    format_info = data.get("format", {})
    duration_raw = format_info.get("duration") or video_stream.get("duration") or "0"
    try:
        duration = max(0.0, float(duration_raw))
    except (TypeError, ValueError):
        duration = 0.0

    return {
        "mediaType": "video",
        "duration": duration,
        "width": int(video_stream.get("width") or 0),
        "height": int(video_stream.get("height") or 0),
        "videoCodec": video_stream.get("codec_name"),
        "audio": bool(audio_streams),
        "audioCodec": audio_streams[0].get("codec_name") if audio_streams else None,
        "fps": parse_fps(video_stream.get("avg_frame_rate") or video_stream.get("r_frame_rate")),
        "format": format_info.get("format_name"),
        "bitRate": int(format_info.get("bit_rate") or 0),
    }


def probe_image(path: Path) -> dict:
    data = run_json_command(
        [
            ffmpeg_binary("ffprobe"),
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ]
    )
    streams = data.get("streams", [])
    video_stream = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    if not video_stream:
        raise RuntimeError("El archivo importado no contiene una imagen valida.")

    format_info = data.get("format", {})
    return {
        "mediaType": "image",
        "duration": DEFAULT_IMAGE_DURATION,
        "width": int(video_stream.get("width") or 0),
        "height": int(video_stream.get("height") or 0),
        "videoCodec": video_stream.get("codec_name"),
        "audio": False,
        "audioCodec": None,
        "fps": None,
        "format": format_info.get("format_name"),
        "bitRate": int(format_info.get("bit_rate") or 0),
    }


def probe_media(path: Path, original_name: str, content_type: str = "") -> dict:
    if is_image_media(original_name, content_type):
        return probe_image(path)
    return probe_video(path)


def add_source(original_name: str, stored_path: Path, metadata: dict) -> dict:
    source_id = uuid.uuid4().hex
    source = {
        "id": source_id,
        "originalName": original_name,
        "storedName": stored_path.name,
        "path": str(stored_path),
        "url": f"/media/uploads/{stored_path.name}",
        "sizeBytes": stored_path.stat().st_size,
        "importedAt": utc_now(),
        "metadata": metadata,
    }
    library = load_library()
    library.setdefault("sources", []).append(source)
    save_library(library)
    return source


def thumbnail_file(source: dict, time_value: float) -> Path:
    source_id = re.sub(r"[^A-Za-z0-9_-]", "_", source["id"])
    frame_key = int(max(0.0, time_value) * 2)
    return THUMBNAILS_DIR / f"{source_id}_{frame_key}.jpg"


def ensure_thumbnail(source: dict, time_value: float) -> Path:
    target = thumbnail_file(source, time_value)
    if target.exists() and target.stat().st_size > 0:
        return target

    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".tmp.jpg")
    command = [
        ffmpeg_binary("ffmpeg"),
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        format_time_value(max(0.0, time_value)),
        "-i",
        str(source["path"]),
        "-frames:v",
        "1",
        "-vf",
        "scale=220:-1",
        "-q:v",
        "4",
        str(tmp),
    ]
    result = subprocess.run(command, text=True, capture_output=True, check=False)
    if result.returncode != 0 or not tmp.exists() or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        detail = result.stderr.strip() or "No se pudo generar la miniatura."
        raise RuntimeError(detail)
    tmp.replace(target)
    return target


def waveform_file(source: dict, start: float, end: float, width: int) -> Path:
    source_id = re.sub(r"[^A-Za-z0-9_-]", "_", source["id"])
    start_key = int(max(0.0, start) * 100)
    end_key = int(max(0.0, end) * 100)
    width_key = min(max(width, WAVEFORM_MIN_WIDTH), WAVEFORM_MAX_WIDTH)
    return WAVEFORMS_DIR / f"{source_id}_{start_key}_{end_key}_{width_key}_v{WAVEFORM_CACHE_VERSION}.png"


def ensure_waveform(source: dict, start: float, end: float, width: int) -> Path:
    if not source.get("metadata", {}).get("audio"):
        raise RuntimeError("El video no tiene pista de audio.")
    duration = max(0.05, end - start)
    width = min(max(int(width), WAVEFORM_MIN_WIDTH), WAVEFORM_MAX_WIDTH)
    target = waveform_file(source, start, end, width)
    if target.exists() and target.stat().st_size > 0:
        return target

    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".tmp.png")
    command = [
        ffmpeg_binary("ffmpeg"),
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        format_time_value(max(0.0, start)),
        "-t",
        format_time_value(duration),
        "-i",
        str(source["path"]),
        "-filter_complex",
        (
            "aformat=channel_layouts=mono,"
            f"showwavespic=s={width}x{WAVEFORM_HEIGHT}:colors=0x33c4a7:scale=sqrt"
        ),
        "-frames:v",
        "1",
        str(tmp),
    ]
    result = subprocess.run(command, text=True, capture_output=True, check=False)
    if result.returncode != 0 or not tmp.exists() or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        detail = result.stderr.strip() or "No se pudo generar la forma de onda."
        raise RuntimeError(detail)
    tmp.replace(target)
    return target


def json_error(message: str, status: HTTPStatus = HTTPStatus.BAD_REQUEST) -> tuple[int, dict]:
    return status.value, {"error": message}


def read_request_json(handler: BaseHTTPRequestHandler) -> dict:
    raw_length = handler.headers.get("Content-Length")
    if raw_length is None:
        raise ValueError("Falta Content-Length.")
    try:
        length = int(raw_length)
    except ValueError as exc:
        raise ValueError("Content-Length invalido.") from exc
    body = handler.rfile.read(length)
    if not body:
        return {}
    try:
        data = json.loads(body.decode("utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError("JSON invalido.") from exc
    if not isinstance(data, dict):
        raise ValueError("El cuerpo JSON debe ser un objeto.")
    return data


def validate_clips(raw_clips: object, fallback_source_id: str = "") -> tuple[list[dict], list[dict]]:
    if not isinstance(raw_clips, list) or not raw_clips:
        raise ValueError("Anade al menos un clip a la timeline antes de exportar.")

    clips = []
    sources_by_id: dict[str, dict] = {}
    cursor = 0.0
    for index, clip in enumerate(raw_clips, start=1):
        if not isinstance(clip, dict):
            raise ValueError(f"Clip {index}: formato invalido.")
        source_id = str(clip.get("sourceId") or fallback_source_id or "")
        if not source_id:
            raise ValueError(f"Clip {index}: falta la fuente.")
        source = sources_by_id.get(source_id)
        if source is None:
            source = find_source(source_id)
            if not source:
                raise ValueError(f"Clip {index}: fuente no encontrada.")
            sources_by_id[source_id] = source
        try:
            start = float(clip.get("start"))
            end = float(clip.get("end"))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Clip {index}: inicio/fin invalidos.") from exc
        if start < 0:
            raise ValueError(f"Clip {index}: el inicio no puede ser negativo.")
        if end <= start:
            raise ValueError(f"Clip {index}: el final debe ser mayor que el inicio.")
        duration = float(source.get("metadata", {}).get("duration") or 0)
        if duration and not source_is_image(source) and end > duration + 0.08:
            raise ValueError(f"Clip {index}: el final supera la duracion del medio.")
        clip_duration = max(0.0, end - start)
        try:
            timeline_start = float(clip.get("timelineStart", cursor))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Clip {index}: posicion de timeline invalida.") from exc
        try:
            track = int(float(clip.get("track", 1)))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Clip {index}: pista invalida.") from exc
        try:
            scale = float(clip.get("scale", 1))
            offset_x = float(clip.get("x", 0))
            offset_y = float(clip.get("y", 0))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Clip {index}: transformacion invalida.") from exc
        timeline_start = max(0.0, timeline_start)
        track = min(max(track, 0), 7)
        scale = min(max(scale, 0.08), 6.0)
        offset_x = min(max(offset_x, -2.0), 2.0)
        offset_y = min(max(offset_y, -2.0), 2.0)
        clips.append(
            {
                "id": str(clip.get("id") or f"clip-{index}"),
                "label": str(clip.get("label") or f"Clip {index}")[:80],
                "sourceId": source_id,
                "start": round(start, 4),
                "end": round(end, 4),
                "timelineStart": round(timeline_start, 4),
                "track": track,
                "scale": round(scale, 4),
                "x": round(offset_x, 4),
                "y": round(offset_y, 4),
            }
        )
        cursor += clip_duration
    return clips, list(sources_by_id.values())


def format_time_value(value: float) -> str:
    return f"{value:.4f}".rstrip("0").rstrip(".")


def total_clip_duration(clips: list[dict]) -> float:
    return sum(max(0.0, float(clip["end"]) - float(clip["start"])) for clip in clips)


def total_timeline_duration(clips: list[dict]) -> float:
    total = 0.0
    for clip in clips:
        start = float(clip.get("timelineStart", 0))
        total = max(total, start + max(0.0, float(clip["end"]) - float(clip["start"])))
    return total


def parse_ffmpeg_timecode(value: str) -> float | None:
    try:
        hours, minutes, seconds = value.split(":", 2)
        return int(hours) * 3600 + int(minutes) * 60 + float(seconds)
    except (ValueError, AttributeError):
        return None


def parse_progress_seconds(key: str, value: str) -> float | None:
    try:
        if key == "out_time_us":
            return max(0.0, float(value) / 1_000_000)
        if key == "out_time_ms":
            # FFmpeg's out_time_ms progress field is microseconds in practice.
            return max(0.0, float(value) / 1_000_000)
    except ValueError:
        return None
    if key == "out_time":
        return parse_ffmpeg_timecode(value)
    return None


def collect_process_stderr(pipe, lines: deque[str]) -> None:
    if not pipe:
        return
    for line in pipe:
        lines.append(line.rstrip())


def even_dimension(value: object, fallback: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = fallback
    number = max(2, number)
    return number if number % 2 == 0 else number - 1


def build_filter_complex(clips: list[dict], sources: list[dict], has_audio: bool, total_duration: float) -> str:
    sources_by_id = {source["id"]: source for source in sources}
    input_indexes = {source["id"]: index for index, source in enumerate(sources)}
    output_source = next((source for source in sources if not source_is_image(source)), sources_by_id[clips[0]["sourceId"]])
    output_width = even_dimension(output_source.get("metadata", {}).get("width"), 1280)
    output_height = even_dimension(output_source.get("metadata", {}).get("height"), 720)
    parts: list[str] = []
    video_labels: list[str] = []
    audio_labels: list[str] = []
    for index, clip in enumerate(clips):
        source = sources_by_id[clip["sourceId"]]
        input_index = input_indexes[clip["sourceId"]]
        start = format_time_value(clip["start"])
        end = format_time_value(clip["end"])
        duration = format_time_value(max(0.05, clip["end"] - clip["start"]))
        timeline_start = format_time_value(float(clip.get("timelineStart", 0)))
        delay_ms = max(0, int(round(float(clip.get("timelineStart", 0)) * 1000)))
        clip_scale = format_time_value(float(clip.get("scale", 1)))
        if source_is_image(source):
            parts.append(
                f"[{input_index}:v]loop=loop=-1:size=1:start=0,"
                f"trim=duration={duration},setpts=PTS-STARTPTS,"
                f"scale={output_width}:{output_height}:force_original_aspect_ratio=decrease,"
                f"pad={output_width}:{output_height}:(ow-iw)/2:(oh-ih)/2:color=black@0,"
                f"setsar=1,fps=30,format=rgba,"
                f"scale=iw*{clip_scale}:ih*{clip_scale},setpts=PTS+{timeline_start}/TB[v{index}]"
            )
        else:
            parts.append(
                f"[{input_index}:v]trim=start={start}:end={end},setpts=PTS-STARTPTS,"
                f"scale={output_width}:{output_height}:force_original_aspect_ratio=decrease,"
                f"pad={output_width}:{output_height}:(ow-iw)/2:(oh-ih)/2:color=black@0,"
                f"setsar=1,fps=30,format=rgba,"
                f"scale=iw*{clip_scale}:ih*{clip_scale},setpts=PTS+{timeline_start}/TB[v{index}]"
            )
        video_labels.append(f"[v{index}]")
        if has_audio:
            if source.get("metadata", {}).get("audio"):
                parts.append(
                    f"[{input_index}:a]atrim=start={start}:end={end},asetpts=PTS-STARTPTS,"
                    f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
                    f"adelay={delay_ms}|{delay_ms}[a{index}]"
                )
            else:
                parts.append(
                    "anullsrc=channel_layout=stereo:sample_rate=48000,"
                    f"atrim=duration={duration},asetpts=PTS-STARTPTS,"
                    f"adelay={delay_ms}|{delay_ms}[a{index}]"
                )
            audio_labels.append(f"[a{index}]")

    parts.append(
        f"color=c=black:s={output_width}x{output_height}:d={format_time_value(total_duration)},format=rgba[base]"
    )
    previous = "[base]"
    overlay_order = sorted(range(len(clips)), key=lambda item: (-int(clips[item].get("track", 1)), item))
    for order_index, clip_index in enumerate(overlay_order):
        output = "[outv]" if order_index == len(overlay_order) - 1 else f"[mixv{order_index}]"
        offset_x = float(clips[clip_index].get("x", 0)) * output_width
        offset_y = float(clips[clip_index].get("y", 0)) * output_height
        parts.append(
            f"{previous}[v{clip_index}]overlay="
            f"x=(W-w)/2+{format_time_value(offset_x)}:"
            f"y=(H-h)/2+{format_time_value(offset_y)}:"
            f"eof_action=pass:shortest=0{output}"
        )
        previous = output

    if has_audio:
        parts.append(
            f"{''.join(audio_labels)}amix=inputs={len(audio_labels)}:duration=longest:dropout_transition=0,"
            f"atrim=duration={format_time_value(total_duration)}[outa]"
        )
    return ";".join(parts)


def set_job(job_id: str, **updates: object) -> None:
    with JOBS_LOCK:
        job = JOBS.setdefault(job_id, {})
        job.update(updates)
        job["updatedAt"] = utc_now()


def get_job(job_id: str) -> dict | None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        return dict(job) if job else None


def export_worker(job_id: str, sources: list[dict], clips: list[dict], output_name: str) -> None:
    output_path = EXPORTS_DIR / output_name
    has_audio = any(bool(source.get("metadata", {}).get("audio")) for source in sources)
    total_duration = max(0.05, total_timeline_duration(clips))

    set_job(job_id, status="running", message="Preparando filtros de recorte.")
    filter_complex = build_filter_complex(clips, sources, has_audio, total_duration)
    command = [
        ffmpeg_binary("ffmpeg"),
        "-y",
        "-hide_banner",
        "-nostats",
        "-progress",
        "pipe:1",
    ]
    for source in sources:
        command.extend(["-i", str(source["path"])])
    command.extend(["-filter_complex", filter_complex, "-map", "[outv]"])
    if has_audio:
        command.extend(["-map", "[outa]"])
    command.extend(
        [
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
        ]
    )
    if has_audio:
        command.extend(["-c:a", "aac", "-b:a", "160k"])
    command.extend(["-movflags", "+faststart", str(output_path)])

    started = time.time()
    set_job(
        job_id,
        status="running",
        message="Exportando MP4 con FFmpeg.",
        progress={
            "percent": 0,
            "processedSeconds": 0,
            "totalSeconds": round(total_duration, 3),
        },
    )
    stderr_lines: deque[str] = deque(maxlen=80)
    process = subprocess.Popen(
        command,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    stderr_thread = threading.Thread(target=collect_process_stderr, args=(process.stderr, stderr_lines), daemon=True)
    stderr_thread.start()

    last_percent = -1.0
    if process.stdout:
        for raw_line in process.stdout:
            line = raw_line.strip()
            if "=" not in line:
                continue
            key, value = line.split("=", 1)
            seconds = parse_progress_seconds(key, value)
            if seconds is not None:
                percent = min(99.0, max(0.0, (seconds / total_duration) * 100))
                if percent - last_percent >= 0.5 or percent >= 99:
                    last_percent = percent
                    set_job(
                        job_id,
                        status="running",
                        message=f"Exportando... {percent:.0f}%",
                        progress={
                            "percent": round(percent, 1),
                            "processedSeconds": round(min(seconds, total_duration), 3),
                            "totalSeconds": round(total_duration, 3),
                        },
                    )
            elif key == "progress" and value == "end":
                set_job(
                    job_id,
                    status="running",
                    message="Finalizando exportacion...",
                    progress={
                        "percent": 99,
                        "processedSeconds": round(total_duration, 3),
                        "totalSeconds": round(total_duration, 3),
                    },
                )

    returncode = process.wait()
    stderr_thread.join(timeout=1)
    elapsed = round(time.time() - started, 2)
    if returncode != 0:
        set_job(
            job_id,
            status="error",
            message="FFmpeg no pudo exportar el proyecto.",
            error="\n".join(stderr_lines)[-4000:],
            progress={
                "percent": round(max(last_percent, 0), 1),
                "processedSeconds": 0,
                "totalSeconds": round(total_duration, 3),
            },
            elapsedSeconds=elapsed,
        )
        return

    try:
        metadata = probe_video(output_path)
    except RuntimeError:
        metadata = {}
    set_job(
        job_id,
        status="done",
        message="Exportacion completada.",
        progress={
            "percent": 100,
            "processedSeconds": round(total_duration, 3),
            "totalSeconds": round(total_duration, 3),
        },
        output={
            "name": output_path.name,
            "url": f"/media/exports/{output_path.name}",
            "sizeBytes": output_path.stat().st_size,
            "metadata": metadata,
        },
        elapsedSeconds=elapsed,
    )


class VideoEditorHandler(BaseHTTPRequestHandler):
    server_version = "HyprCut/0.1"

    def log_message(self, fmt: str, *args: object) -> None:
        print(f"{self.address_string()} - {fmt % args}")

    def send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/":
            self.serve_file(STATIC_DIR / "index.html")
            return
        if path == "/api/health":
            self.send_json(
                {
                    "ok": True,
                    "ffmpeg": bool(shutil.which("ffmpeg")),
                    "ffprobe": bool(shutil.which("ffprobe")),
                }
            )
            return
        if path == "/api/library":
            library = load_library()
            safe_sources = [{key: value for key, value in source.items() if key != "path"} for source in library["sources"]]
            self.send_json({"sources": safe_sources})
            return
        if path == "/api/thumbnail":
            self.handle_thumbnail(parsed.query)
            return
        if path == "/api/waveform":
            self.handle_waveform(parsed.query)
            return
        if path.startswith("/api/jobs/"):
            job_id = path.rsplit("/", 1)[-1]
            job = get_job(job_id)
            if not job:
                self.send_json({"error": "Trabajo no encontrado."}, HTTPStatus.NOT_FOUND.value)
                return
            self.send_json({"job": job})
            return
        if path.startswith("/static/"):
            self.serve_file(STATIC_DIR / safe_filename(path.removeprefix("/static/"), "index.html"))
            return
        if path.startswith("/media/uploads/"):
            self.serve_file(UPLOADS_DIR / safe_filename(path.removeprefix("/media/uploads/")), ranged=True)
            return
        if path.startswith("/media/exports/"):
            self.serve_file(EXPORTS_DIR / safe_filename(path.removeprefix("/media/exports/")), ranged=True)
            return
        self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/import":
            self.handle_import(parsed.query)
            return
        if parsed.path == "/api/export":
            self.handle_export()
            return
        self.send_json({"error": "Endpoint no encontrado."}, HTTPStatus.NOT_FOUND.value)

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/library":
            removed = clear_library()
            self.send_json({"removed": removed})
            return
        if parsed.path.startswith("/api/library/"):
            source_id = parsed.path.rsplit("/", 1)[-1]
            if not remove_source(source_id):
                self.send_json({"error": "Importacion no encontrada."}, HTTPStatus.NOT_FOUND.value)
                return
            self.send_json({"removed": 1})
            return
        self.send_json({"error": "Endpoint no encontrado."}, HTTPStatus.NOT_FOUND.value)

    def handle_thumbnail(self, query: str) -> None:
        params = parse_qs(query)
        source_id = str(params.get("sourceId", [""])[0])
        try:
            time_value = float(params.get("time", ["0"])[0])
        except ValueError:
            time_value = 0.0
        source = find_source(source_id)
        if not source:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        duration = float(source.get("metadata", {}).get("duration") or 0)
        if source_is_image(source):
            time_value = 0.0
        elif duration:
            time_value = min(max(0.0, time_value), max(0.0, duration - 0.05))
        try:
            thumbnail = ensure_thumbnail(source, time_value)
        except RuntimeError as exc:
            self.send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR.value)
            return
        self.serve_file(thumbnail)

    def handle_waveform(self, query: str) -> None:
        params = parse_qs(query)
        source_id = str(params.get("sourceId", [""])[0])
        source = find_source(source_id)
        if not source:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        duration = float(source.get("metadata", {}).get("duration") or 0)
        try:
            start = float(params.get("start", ["0"])[0])
            end = float(params.get("end", [str(duration)])[0])
            width = int(float(params.get("width", ["1200"])[0]))
        except ValueError:
            self.send_json({"error": "Parametros de waveform invalidos."}, HTTPStatus.BAD_REQUEST.value)
            return
        start = max(0.0, start)
        end = max(start + 0.05, end)
        if duration:
            start = min(start, max(0.0, duration - 0.05))
            end = min(max(start + 0.05, end), duration)
        try:
            waveform = ensure_waveform(source, start, end, width)
        except RuntimeError as exc:
            self.send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR.value)
            return
        self.serve_file(waveform)

    def handle_import(self, query: str) -> None:
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            self.send_json({"error": "Falta Content-Length."}, HTTPStatus.LENGTH_REQUIRED.value)
            return
        try:
            length = int(raw_length)
        except ValueError:
            self.send_json({"error": "Content-Length invalido."}, HTTPStatus.BAD_REQUEST.value)
            return
        if length <= 0:
            self.send_json({"error": "El archivo esta vacio."}, HTTPStatus.BAD_REQUEST.value)
            return
        if length > MAX_IMPORT_BYTES:
            self.send_json({"error": "El archivo supera el limite de importacion."}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE.value)
            return

        params = parse_qs(query)
        original_name = safe_filename(params.get("filename", ["media.bin"])[0], "media.bin")
        stored_name = f"{uuid.uuid4().hex}_{original_name}"
        destination = UPLOADS_DIR / stored_name

        remaining = length
        try:
            with destination.open("wb") as handle:
                while remaining:
                    chunk = self.rfile.read(min(CHUNK_SIZE, remaining))
                    if not chunk:
                        raise RuntimeError("La subida se interrumpio antes de completar el archivo.")
                    handle.write(chunk)
                    remaining -= len(chunk)
            metadata = probe_media(destination, original_name, self.headers.get("Content-Type", ""))
            source = add_source(original_name, destination, metadata)
        except Exception as exc:
            destination.unlink(missing_ok=True)
            self.send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST.value)
            return

        safe_source = {key: value for key, value in source.items() if key != "path"}
        self.send_json({"source": safe_source}, HTTPStatus.CREATED.value)

    def handle_export(self) -> None:
        try:
            data = read_request_json(self)
            fallback_source_id = str(data.get("sourceId") or "")
            clips, sources = validate_clips(data.get("clips"), fallback_source_id)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST.value)
            return

        requested_name = safe_filename(str(data.get("outputName") or "export.mp4"), "export.mp4")
        if not requested_name.lower().endswith(".mp4"):
            requested_name += ".mp4"
        output_name = f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:8]}_{requested_name}"
        job_id = uuid.uuid4().hex
        set_job(
            job_id,
            id=job_id,
            status="queued",
            message="Trabajo de exportacion en cola.",
            progress={
                "percent": 0,
                "processedSeconds": 0,
                "totalSeconds": round(total_timeline_duration(clips), 3),
            },
            createdAt=utc_now(),
            sourceIds=[source["id"] for source in sources],
            clips=clips,
        )
        thread = threading.Thread(target=export_worker, args=(job_id, sources, clips, output_name), daemon=True)
        thread.start()
        self.send_json({"job": get_job(job_id)}, HTTPStatus.ACCEPTED.value)

    def serve_file(self, path: Path, ranged: bool = False) -> None:
        if not path.exists() or not path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        file_size = path.stat().st_size
        range_header = self.headers.get("Range") if ranged else None

        if range_header:
            match = re.match(r"bytes=(\d*)-(\d*)$", range_header.strip())
            if not match:
                self.send_error(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                return
            start_raw, end_raw = match.groups()
            start = int(start_raw) if start_raw else 0
            end = int(end_raw) if end_raw else file_size - 1
            if start >= file_size or end < start:
                self.send_error(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                return
            end = min(end, file_size - 1)
            length = end - start + 1
            self.send_response(HTTPStatus.PARTIAL_CONTENT)
            self.send_header("Content-Type", content_type)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.send_header("Content-Length", str(length))
            self.end_headers()
            with path.open("rb") as handle:
                handle.seek(start)
                remaining = length
                while remaining:
                    chunk = handle.read(min(CHUNK_SIZE, remaining))
                    if not chunk:
                        break
                    try:
                        self.wfile.write(chunk)
                    except (BrokenPipeError, ConnectionResetError):
                        return
                    remaining -= len(chunk)
            return

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(file_size))
        if ranged:
            self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        with path.open("rb") as handle:
            try:
                shutil.copyfileobj(handle, self.wfile)
            except (BrokenPipeError, ConnectionResetError):
                return


def create_server(host: str, port: int) -> ThreadingHTTPServer:
    ensure_dirs()
    return ThreadingHTTPServer((host, port), VideoEditorHandler)


def main() -> None:
    parser = argparse.ArgumentParser(description="Editor de video local con FFmpeg.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args()

    ensure_dirs()
    for binary in ("ffmpeg", "ffprobe"):
        ffmpeg_binary(binary)

    httpd = create_server(args.host, args.port)
    host, port = httpd.server_address[:2]
    print(f"HyprCut listo en http://{host}:{port}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
