"""把 HLS(m3u8) / mp4 / mp3 的音频解码成本地 WAV，供 whisper 转写。"""
import sys
import wave
from pathlib import Path

import av
import numpy as np


def extract_audio(url, out_path, max_seconds=1800):
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    container = av.open(url, timeout=(15, 20))
    astream = None
    for s in container.streams:
        if s.type == "audio":
            astream = s
            break
    if astream is None:
        container.close()
        raise RuntimeError("no audio stream")

    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    pcm = bytearray()
    total = 0
    for frame in container.decode(astream):
        for rf in resampler.resample(frame):
            arr = rf.to_ndarray()
            pcm += arr.tobytes()
            total += arr.shape[-1]
        if total / 16000.0 > max_seconds:
            break
    # flush
    try:
        for rf in resampler.resample(None):
            arr = rf.to_ndarray()
            pcm += arr.tobytes()
    except Exception:
        pass
    container.close()

    with wave.open(str(out_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(bytes(pcm))
    return out_path, total / 16000.0


if __name__ == "__main__":
    url = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else "audio/from_url.wav"
    p, secs = extract_audio(url, out)
    print(f"saved {p}  {secs:.1f}s  {p.stat().st_size} bytes")
