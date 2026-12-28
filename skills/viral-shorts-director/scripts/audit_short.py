#!/usr/bin/env python3
"""Audyt krótkiego pionowego MP4: metadane ffprobe, klatki 1/s, plansza kontaktowa.

Użycie:
  python3 audit_short.py <plik.mp4> [--out DIR] [--fps 1] [--scale 270:480]

Wypisuje JSON na stdout i zapisuje klatki + contact_sheet.jpg w katalogu wyjściowym.
Transkrypcji nie robi (użyj manus-speech-to-text lub Whisper w repo) — skrypt przygotowuje
klatki do oceny vision/QA semantycznego wg skills/shorts-editor-qa.
"""
import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"Polecenie nie powiodło się: {' '.join(cmd)}\n{r.stderr[-2000:]}")
    return r.stdout


def probe(path: Path) -> dict:
    out = run(["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)])
    return json.loads(out)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("video", help="Ścieżka do MP4 shorta")
    ap.add_argument("--out", default="", help="Katalog wyjściowy (domyślnie ./audit_<nazwa>)")
    ap.add_argument("--fps", type=float, default=1.0, help="Klatek na sekundę (domyślnie 1)")
    ap.add_argument("--scale", default="270:480", help="Skala klatek W:H")
    args = ap.parse_args()

    video = Path(args.video).expanduser().resolve()
    if not video.exists():
        print(json.dumps({"error": f"Brak pliku: {video}"}, ensure_ascii=False, indent=2))
        return 2
    for tool in ("ffprobe", "ffmpeg"):
        if shutil.which(tool) is None:
            print(json.dumps({"error": f"Brak narzędzia {tool} w PATH"}, ensure_ascii=False, indent=2))
            return 2

    outdir = Path(args.out).expanduser().resolve() if args.out else Path.cwd() / f"audit_{video.stem[:40]}"
    frames_dir = outdir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    meta = probe(video)
    fmt = meta.get("format", {})
    streams = meta.get("streams", [])
    vstream = next((s for s in streams if s.get("codec_type") == "video"), {})
    astream = next((s for s in streams if s.get("codec_type") == "audio"), {})
    duration = float(fmt.get("duration") or vstream.get("duration") or 0)
    width, height = int(vstream.get("width") or 0), int(vstream.get("height") or 0)

    run(["ffmpeg", "-y", "-i", str(video), "-vf", f"fps={args.fps},scale={args.scale}",
         str(frames_dir / "f%03d.jpg")])
    frames = sorted(str(p) for p in frames_dir.glob("*.jpg"))

    contact = outdir / "contact_sheet.jpg"
    cols = 6
    rows = max(1, (len(frames) + cols - 1) // cols)
    try:
        run(["ffmpeg", "-y", "-i", str(video), "-vf",
             f"fps={args.fps},scale={args.scale},tile={cols}x{rows}:padding=4:margin=4",
             "-frames:v", "1", str(contact)])
        contact_path = str(contact)
    except RuntimeError:
        contact_path = None

    def num(x):
        try:
            return float(x)
        except (TypeError, ValueError):
            return None

    report = {
        "file": str(video),
        "duration_seconds": duration,
        "width": width,
        "height": height,
        "aspect": f"{width}:{height}" if width and height else None,
        "is_vertical_9_16": bool(width and height and abs(width / height - 9 / 16) < 0.02),
        "fps": vstream.get("avg_frame_rate"),
        "video_codec": vstream.get("codec_name"),
        "audio_codec": astream.get("codec_name"),
        "has_audio": bool(astream),
        "size_bytes": video.stat().st_size,
        "frames_dir": str(frames_dir),
        "frame_count": len(frames),
        "contact_sheet": contact_path,
        "qa_hints": {
            "duration_in_17_28": 17 <= duration <= 28 if duration else None,
            "target_18s": abs(duration - 18) <= 1.5 if duration else None,
            "checklist": [
                "Klatka sceny 1 (0-2 s): podmiot kosztu + liczba na napisie, bez obcych motywów",
                "Każda klatka: napis karaoke niezasłonięty, zgodny z lektorem",
                "Ostatnie ujęcie: brandowa plansza CTA, nie stock",
                "Obraz każdej sceny zgodny z wypowiedzią (match=false = blocker)",
            ],
        },
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
