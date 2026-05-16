#!/usr/bin/env python3
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402


def request_json(url: str, data: bytes | None = None, headers: dict | None = None) -> dict:
    request = urllib.request.Request(url, data=data, headers=headers or {})
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read().decode("utf-8"))


def make_sample(path: Path, size: str = "320x180", frequency: int = 880) -> None:
    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"testsrc=duration=4:size={size}:rate=25",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency={frequency}:duration=4",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        str(path),
    ]
    subprocess.run(command, check=True)


def make_image(path: Path, size: str = "320x180") -> None:
    command = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"color=c=red:s={size}",
        "-frames:v",
        "1",
        str(path),
    ]
    subprocess.run(command, check=True)


def main() -> None:
    original_dirs = (
        server.DATA_DIR,
        server.UPLOADS_DIR,
        server.EXPORTS_DIR,
        server.THUMBNAILS_DIR,
        server.WAVEFORMS_DIR,
        server.LIBRARY_FILE,
    )
    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            temp_root = Path(tmpdir)
            server.DATA_DIR = temp_root / "data"
            server.UPLOADS_DIR = temp_root / "uploads"
            server.EXPORTS_DIR = temp_root / "exports"
            server.THUMBNAILS_DIR = temp_root / "thumbnails"
            server.WAVEFORMS_DIR = temp_root / "waveforms"
            server.LIBRARY_FILE = server.DATA_DIR / "library.json"

            httpd = server.create_server("127.0.0.1", 0)
            port = httpd.server_address[1]
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{port}"

            sample = temp_root / "sample.mp4"
            make_sample(sample)
            sample_b = temp_root / "sample-b.mp4"
            make_sample(sample_b, size="240x180", frequency=440)
            image = temp_root / "poster.png"
            make_image(image)

            health = request_json(f"{base}/api/health")
            assert health["ffmpeg"] and health["ffprobe"], health

            html = urllib.request.urlopen(f"{base}/", timeout=10).read().decode("utf-8")
            assert "HyprCut" in html

            with sample.open("rb") as handle:
                imported = request_json(
                    f"{base}/api/import?filename={urllib.parse.quote(sample.name)}",
                    data=handle.read(),
                    headers={"Content-Type": "application/octet-stream"},
                )
            source = imported["source"]
            with sample_b.open("rb") as handle:
                imported_b = request_json(
                    f"{base}/api/import?filename={urllib.parse.quote(sample_b.name)}",
                    data=handle.read(),
                    headers={"Content-Type": "application/octet-stream"},
                )
            source_b = imported_b["source"]
            with image.open("rb") as handle:
                imported_image = request_json(
                    f"{base}/api/import?filename={urllib.parse.quote(image.name)}",
                    data=handle.read(),
                    headers={"Content-Type": "application/octet-stream"},
                )
            image_source = imported_image["source"]
            assert source["metadata"]["duration"] >= 3.5
            assert source_b["metadata"]["duration"] >= 3.5
            assert image_source["metadata"]["mediaType"] == "image"
            assert image_source["metadata"]["duration"] == server.DEFAULT_IMAGE_DURATION
            thumb_url = f"{base}/api/thumbnail?sourceId={source['id']}&time=1.0"
            thumb = urllib.request.urlopen(thumb_url, timeout=20).read()
            assert thumb[:3] == b"\xff\xd8\xff", "thumbnail endpoint did not return a JPEG"
            image_thumb_url = f"{base}/api/thumbnail?sourceId={image_source['id']}&time=1.0"
            image_thumb = urllib.request.urlopen(image_thumb_url, timeout=20).read()
            assert image_thumb[:3] == b"\xff\xd8\xff", "image thumbnail endpoint did not return a JPEG"
            waveform_url = (
                f"{base}/api/waveform?sourceId={source['id']}&start=0.25&end=1.25&width=800"
            )
            waveform = urllib.request.urlopen(waveform_url, timeout=20).read()
            assert waveform[:8] == b"\x89PNG\r\n\x1a\n", "waveform endpoint did not return a PNG"

            export_payload = {
                "sourceId": source["id"],
                "outputName": "smoke-export.mp4",
                "clips": [
                    {"id": "a", "sourceId": source["id"], "start": 0.25, "end": 2.25, "timelineStart": 0, "track": 1},
                    {"id": "b", "sourceId": source_b["id"], "start": 2.0, "end": 3.0, "timelineStart": 0.5, "track": 0},
                    {
                        "id": "c",
                        "sourceId": image_source["id"],
                        "start": 0,
                        "end": 7,
                        "timelineStart": 1.1,
                        "track": 0,
                        "scale": 0.6,
                        "x": 0.18,
                        "y": -0.12,
                    },
                ],
            }
            job = request_json(
                f"{base}/api/export",
                data=json.dumps(export_payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )["job"]

            deadline = time.time() + 60
            while time.time() < deadline:
                job = request_json(f"{base}/api/jobs/{job['id']}")["job"]
                if job["status"] in {"done", "error"}:
                    break
                time.sleep(0.4)
            assert job["status"] == "done", job

            output_name = Path(job["output"]["url"]).name
            output_path = server.EXPORTS_DIR / output_name
            assert output_path.exists() and output_path.stat().st_size > 0
            metadata = server.probe_video(output_path)
            assert 7.8 <= metadata["duration"] <= 8.5, metadata

            delete_request = urllib.request.Request(
                f"{base}/api/library/{source['id']}",
                method="DELETE",
            )
            deleted = json.loads(urllib.request.urlopen(delete_request, timeout=10).read().decode("utf-8"))
            assert deleted["removed"] == 1, deleted
            delete_request_b = urllib.request.Request(
                f"{base}/api/library/{source_b['id']}",
                method="DELETE",
            )
            deleted_b = json.loads(urllib.request.urlopen(delete_request_b, timeout=10).read().decode("utf-8"))
            assert deleted_b["removed"] == 1, deleted_b
            delete_request_image = urllib.request.Request(
                f"{base}/api/library/{image_source['id']}",
                method="DELETE",
            )
            deleted_image = json.loads(urllib.request.urlopen(delete_request_image, timeout=10).read().decode("utf-8"))
            assert deleted_image["removed"] == 1, deleted_image
            library = request_json(f"{base}/api/library")
            assert library["sources"] == [], library
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        raise
    finally:
        if "httpd" in locals():
            httpd.shutdown()
            httpd.server_close()
        (
            server.DATA_DIR,
            server.UPLOADS_DIR,
            server.EXPORTS_DIR,
            server.THUMBNAILS_DIR,
            server.WAVEFORMS_DIR,
            server.LIBRARY_FILE,
        ) = original_dirs

    print("smoke_test ok")


if __name__ == "__main__":
    main()
