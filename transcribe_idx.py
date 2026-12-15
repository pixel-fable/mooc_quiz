"""转写指定的 m3u8（按 urls.txt 行号），用 small 模型。"""
import sys
from pathlib import Path

from media_audio import extract_audio
from faster_whisper import WhisperModel

IDX = int(sys.argv[1])
NAME = sys.argv[2]

lines = [l.strip() for l in Path("urls.txt").read_text(encoding="utf-8").splitlines() if l.strip()]
url = lines[IDX - 1]

HERE = Path(__file__).resolve().parent
wav = HERE / "audio" / f"{NAME}.wav"

print(f"[1] decoding url #{IDX}", flush=True)
path, secs = extract_audio(url, wav, max_seconds=1800)
print(f"    {path.name} {secs:.1f}s", flush=True)

print("[2] transcribing with small", flush=True)
model = WhisperModel("small", device="cpu", compute_type="int8")
segments, info = model.transcribe(str(path), language="en", beam_size=5, vad_filter=True,
                                  condition_on_previous_text=False)
lines_out = [s.text.strip() for s in segments if s.text.strip()]
text = "\n".join(lines_out)
out = HERE / "captures" / f"transcript_{NAME}.txt"
out.write_text(text, encoding="utf-8")
print(f"-> {out} ({len(text)} chars)", flush=True)
print(text, flush=True)
