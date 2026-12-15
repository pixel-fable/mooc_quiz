"""给一个 m3u8/mp4/mp3 地址，直接出转写文本。

用法: py -3.13 -X utf8 url_to_text.py <url> [名字]
"""
import sys
from pathlib import Path

from media_audio import extract_audio

URL = sys.argv[1]
NAME = sys.argv[2] if len(sys.argv) > 2 else "clip"

HERE = Path(__file__).resolve().parent
WAV = HERE / "audio" / f"{NAME}.wav"

print(f"[1/2] 解码音频: {URL[:100]}", flush=True)
path, secs = extract_audio(URL, WAV, max_seconds=3600)
print(f"      -> {path.name}  {secs:.1f}s  {path.stat().st_size} bytes", flush=True)

if path.stat().st_size < 50000:
    print("音频太小，可能没解出内容", flush=True)
    raise SystemExit(2)

print("[2/2] whisper 转写…", flush=True)
from faster_whisper import WhisperModel

model = WhisperModel("base", device="cpu", compute_type="int8")
segments, info = model.transcribe(str(path), language="en", beam_size=5,
                                  vad_filter=True, condition_on_previous_text=False)
lines = []
for seg in segments:
    t = seg.text.strip()
    if t:
        lines.append(t)
text = "\n".join(lines)

out = HERE / "captures" / f"transcript_{NAME}.txt"
out.write_text(text, encoding="utf-8")
print(f"\n转写完成 {len(text)} 字 -> {out}", flush=True)
print("-" * 60, flush=True)
print(text[:3000], flush=True)
