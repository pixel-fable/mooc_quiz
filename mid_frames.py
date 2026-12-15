"""顺序解码整段视频，保存 t>=START 的帧（每 STEP 秒一张），不用 seek。"""
import sys
from pathlib import Path

import av

IDX = int(sys.argv[1])
START = float(sys.argv[2])
STEP = float(sys.argv[3]) if len(sys.argv) > 3 else 2.0

lines = [l.strip() for l in Path("urls.txt").read_text(encoding="utf-8").splitlines() if l.strip()]
url = lines[IDX - 1]

out = Path("shots") / "mid"
out.mkdir(parents=True, exist_ok=True)
for p in out.glob("*.png"):
    p.unlink()

c = av.open(url, timeout=(20, 30))
vs = None
for s in c.streams:
    if s.type == "video":
        vs = s
        break

n = 0
next_t = START
for frame in c.decode(vs):
    t = frame.time
    if t is None or t < START:
        continue
    if t >= next_t:
        img = frame.to_image()
        w, h = img.size
        if w > 1200:
            img = img.resize((1200, int(h * 1200 / w)))
        n += 1
        img.save(out / f"m{n:02d}_{t:.1f}s.png")
        next_t += STEP
c.close()
print(f"saved {n} frames from {START}s -> {out}")
