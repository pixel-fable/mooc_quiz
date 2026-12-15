"""顺序解码整段视频，只保存最后 N 帧（避免 seek）。"""
import sys
from pathlib import Path

import av

IDX = int(sys.argv[1])
KEEP = int(sys.argv[2]) if len(sys.argv) > 2 else 12

lines = [l.strip() for l in Path("urls.txt").read_text(encoding="utf-8").splitlines() if l.strip()]
url = lines[IDX - 1]

out = Path("shots") / "tail"
out.mkdir(parents=True, exist_ok=True)
for p in out.glob("*.png"):
    p.unlink()

c = av.open(url, timeout=(20, 30))
vs = None
for s in c.streams:
    if s.type == "video":
        vs = s
        break

saved = []
buf = []
for frame in c.decode(vs):
    buf.append(frame)
    if len(buf) > KEEP:
        buf.pop(0)
    if frame.time and frame.time % 5 < 0.2:
        pass
c.close()

n = 0
for fr in buf:
    img = fr.to_image()
    w, h = img.size
    if w > 1500:
        img = img.resize((1500, int(h * 1500 / w)))
    n += 1
    t = fr.time or 0
    img.save(out / f"t{n:02d}_{t:.1f}s.png")
print(f"saved {n} tail frames -> {out}")
