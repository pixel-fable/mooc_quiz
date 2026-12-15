"""逐条探测 urls.txt 里的 m3u8：时长、音轨、并截取前 20 秒试转写。"""
import sys
from pathlib import Path

import av

URLS = [l.strip() for l in Path("urls.txt").read_text(encoding="utf-8").splitlines() if l.strip()]

for i, u in enumerate(URLS, 1):
    tag = u.split("/nos/hls/")[1][:40] if "/nos/hls/" in u else u[:40]
    try:
        c = av.open(u, timeout=(15, 25))
        dur = (c.duration / 1_000_000) if c.duration else None
        kinds = [s.type for s in c.streams]
        print(f"[{i}] {tag}  duration={dur}s  streams={kinds}", flush=True)
        c.close()
    except Exception as e:
        print(f"[{i}] {tag}  ERROR {type(e).__name__}: {str(e)[:120]}", flush=True)
