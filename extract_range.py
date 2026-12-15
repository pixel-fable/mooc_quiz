"""从 m3u8 抽取指定时间段的帧。用法: extract_range.py <url_idx> <start> <end> <step>"""
import sys
from pathlib import Path

import av

IDX = int(sys.argv[1])
START = float(sys.argv[2])
END = float(sys.argv[3])
STEP = float(sys.argv[4]) if len(sys.argv) > 4 else 1.0

lines = [l.strip() for l in Path("urls.txt").read_text(encoding="utf-8").splitlines() if l.strip()]
url = lines[IDX - 1]

out = Path("shots") / "range"
out.mkdir(parents=True, exist_ok=True)
for p in out.glob("*.png"):
    p.unlink()

c = av.open(url, timeout=(15, 25))
vs = None
for s in c.streams:
    if s.type == "video":
        vs = s
        break

# seek
c.seek(int(START * 1_000_000), stream=vs)
n = 0
next_t = START
for frame in c.decode(vs):
    if frame.time is None or frame.time < START:
        continue
    if frame.time > END:
        break
    if frame.time >= next_t:
        img = frame.to_image()
        w, h = img.size
        if w > 1400:
            img = img.resize((1400, int(h * 1400 / w)))
        n += 1
        img.save(out / f"r{n:02d}_{frame.time:.1f}s.png")
        next_t += STEP
c.close()
print(f"saved {n} frames {START}-{END}s -> {out}")
