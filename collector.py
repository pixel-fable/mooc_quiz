"""MOOC 全自动收集器 v3.2

接口
  POST /capture   kind = quiz | audio | courseware | score | filled
  GET  /answers?quiz=<id>   给浏览器取答案
  POST /answers             人工锁定答案（pinned，自动作答不再覆盖）
  GET  /status              运行状态

硬门槛（最重要的规则）
  卷面里出现听力题或填空题，但还没有「音频转写」或「课件原文」时，
  一律不发布答案 —— 绝不用猜测去浪费提交次数。

用法: py -3.13 -X utf8 collector.py [port]
"""
import json
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import answerer

HERE = Path(__file__).resolve().parent
CAPS = HERE / "captures"
CAPS.mkdir(exist_ok=True)
AUDIO_DIR = HERE / "audio"
AUDIO_DIR.mkdir(exist_ok=True)

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8721

_lock = threading.Lock()
STATE = {
    "transcript": "",
    "transcript_at": 0.0,
    "transcript_src": "",
    "courseware": "",
    "courseware_at": 0.0,
    "answers": {},
    "last_quiz": None,
}

_model = None


def log(*a):
    print(*a, flush=True)


# ==========================================================================
# 语音转写
# ==========================================================================
def get_model():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel
        log("[whisper] 加载 base 模型…")
        _model = WhisperModel("base", device="cpu", compute_type="int8")
        log("[whisper] 就绪")
    return _model


def transcribe_file(path):
    model = get_model()
    segments, info = model.transcribe(str(path), language="en", beam_size=5,
                                      vad_filter=True, condition_on_previous_text=False)
    lines = [seg.text.strip() for seg in segments if seg.text.strip()]
    text = "\n".join(lines)
    (CAPS / (path.stem + ".transcript.txt")).write_text(text, encoding="utf-8")
    return text


def download_audio(url):
    name = "audio_" + str(int(time.time())) + ".mp4"
    m = re.search(r"/([A-Za-z0-9_\-]+\.(?:mp3|m4a|mp4|ts))", url)
    if m:
        name = m.group(1)
    dst = AUDIO_DIR / name
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120",
        "Referer": "https://h5.clewm.net/",
    })
    with urllib.request.urlopen(req, timeout=120) as r, open(dst, "wb") as f:
        f.write(r.read())
    return dst


def handle_audio(urls, name):
    for u in urls:
        try:
            p = Path(u[7:] if u.startswith("file:///") else u)
            if p.exists() and p.suffix.lower() in (".mp3", ".m4a", ".wav", ".mp4", ".ts"):
                path = p
                log(f"[audio] 使用本地文件 {path.name}")
            elif re.search(r"\.(m3u8|mp4|ts)(\?|$)", u, re.I):
                log(f"[audio] PyAV 解码流 {u[:90]} …")
                from media_audio import extract_audio
                path, secs = extract_audio(u, AUDIO_DIR / ("stream_" + str(int(time.time())) + ".wav"), max_seconds=600)
                log(f"[audio] 解码完成 {secs:.1f}s -> {path.name}")
            else:
                log(f"[audio] 下载 {u[:90]} …")
                path = download_audio(u)
            log(f"[audio] {path.name} ({path.stat().st_size} bytes)，开始转写…")
            text = transcribe_file(path)
            with _lock:
                STATE["transcript"] = text
                STATE["transcript_at"] = time.time()
                STATE["transcript_src"] = path.name
            log(f"[audio] 转写完成 {len(text)} 字")
            log("-" * 60)
            log(text[:600])
            log("-" * 60)
            with _lock:
                lq = STATE.get("last_quiz")
            if lq:
                log("[audio] 用转写重答刚才那份卷…")
                solve(*lq)
            return
        except Exception as e:
            log(f"[audio] 失败 {u[:70]}: {e}")


# ==========================================================================
# 答题
# ==========================================================================
def solve(quiz_text, quiz_id, page_url):
    with _lock:
        cur = STATE["answers"].get(quiz_id) or {}
        if cur.get("pinned"):
            log(f"[solve] quiz={quiz_id} 答案已人工锁定，跳过")
            return cur.get("answers") or {}

    has_listening = ("Listening" in quiz_text) or ("听力" in quiz_text)
    has_blank = ("填空" in quiz_text) or ("请输入答案" in quiz_text)

    with _lock:
        tr = STATE["transcript"]
        tr_age = time.time() - STATE["transcript_at"] if STATE["transcript_at"] else 1e9
        cw = STATE["courseware"]
        cw_age = time.time() - STATE["courseware_at"] if STATE["courseware_at"] else 1e9

    need_source = has_listening or has_blank
    have_source = (bool(tr) and tr_age <= 7200) or (bool(cw) and cw_age <= 7200)

    if need_source and not have_source:
        log("[拦截] 本卷含听力题或填空题，但还没有音频转写/课件原文 —— 不发布答案")
        log("        → 请先打开该单元的 Listening 音频页，或课件里的 Video Story 正文")
        log("        → 素材到位后会自动重答，不需要重新开卷")
        with _lock:
            STATE["last_quiz"] = (quiz_text, quiz_id, page_url)
        return {}

    sys.path.insert(0, str(HERE))
    import watch_ai as W

    src_tr = tr if (tr and tr_age <= 3600) else ""
    src_cw = cw if (cw and cw_age <= 3600) else ""
    source_text = (src_tr + "\n" + src_cw).strip()
    if not source_text:
        log("[拦截] 没有可用素材，无法给出带证据的答案 —— 不发布")
        with _lock:
            STATE["last_quiz"] = (quiz_text, quiz_id, page_url)
        return {}

    log(f"[solve] 素材：转写 {len(src_tr)} 字 / 课件 {len(src_cw)} 字")

    prompt = answerer.build_prompt(quiz_text, src_tr, src_cw)
    try:
        api_key = W.load_api_key(None)
        text = W.ask_deepseek(prompt, api_key, W.MODEL)
    except Exception as e:
        log(f"[solve] API 失败：{e}")
        return {}

    (CAPS / f"answer_raw_{quiz_id}.txt").write_text(text, encoding="utf-8")

    items = answerer.parse_answer_with_evidence(text)
    verified, rejected = answerer.verify(items, source_text)

    answers = {str(k): v for k, v in verified.items()}
    if not answers:
        log("[拦截] 所有题目的依据都核不上 —— 一题都不发布，避免瞎猜")
        with _lock:
            STATE["last_quiz"] = (quiz_text, quiz_id, page_url)
        return {}

    version = datetime.now().strftime("%Y%m%d%H%M%S")
    with _lock:
        STATE["answers"][quiz_id] = {
            "answers": answers, "version": version, "pinned": False,
            "rejected": {str(k): v for k, v in rejected.items()},
            "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "quality": "evidence_checked",
        }

    log(f"[solve] 通过证据校验 {len(answers)} 题 / 被拒 {len(rejected)} 题 -> /answers?quiz={quiz_id}")
    log("      已确认：" + " ".join(f"{k}:{v}" for k, v in sorted(answers.items(), key=lambda x: int(x[0]))))
    if rejected:
        for k, why in sorted(rejected.items()):
            log(f"      ✗ 第{k}题 不填：{why}")
    return answers


# ==========================================================================
class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if self.path.startswith("/answers"):
            qs = self.path.split("?", 1)[1] if "?" in self.path else ""
            quiz = ""
            for kv in qs.split("&"):
                if kv.startswith("quiz="):
                    quiz = urllib.parse.unquote(kv[5:])
            with _lock:
                data = dict(STATE["answers"].get(quiz) or {})
                if not data and STATE["answers"]:
                    k = max(STATE["answers"], key=lambda z: STATE["answers"][z].get("version", ""))
                    data = dict(STATE["answers"][k])
            if not data:
                return self._json({"answers": None})
            return self._json({"answers": data.get("answers"),
                               "version": data.get("version"),
                               "quality": data.get("quality"),
                               "rejected": data.get("rejected") or {},
                               "at": data.get("at")})

        if self.path.startswith("/status"):
            with _lock:
                return self._json({
                    "transcript_len": len(STATE["transcript"]),
                    "transcript_src": STATE["transcript_src"],
                    "courseware_len": len(STATE["courseware"]),
                    "quizzes": list(STATE["answers"].keys()),
                    "last_quiz": (STATE["last_quiz"] or [None, None])[1],
                })
        return self._json({"ok": True})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8", "replace"))
        except Exception:
            return self._json({"ok": False, "error": "bad json"}, 400)

        if self.path.startswith("/answers"):
            quiz = str(data.get("quiz") or "")
            with _lock:
                STATE["answers"][quiz] = {
                    "answers": data.get("answers") or {},
                    "version": datetime.now().strftime("%Y%m%d%H%M%S"),
                    "pinned": bool(data.get("pin", True)),
                    "quality": "pinned",
                }
            log(f"[answers] 人工锁定 {len(data.get('answers') or {})} 题（quiz={quiz or '默认'}）")
            return self._json({"ok": True})

        if not self.path.startswith("/capture"):
            return self._json({"ok": False}, 404)

        data["received_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        kind = data.get("kind") or "quiz"
        stamp = time.strftime("%H%M%S")

        if kind == "apiprobe":
            (CAPS / f"apiprobe_{stamp}.txt").write_text(text, encoding="utf-8")
            log("\n[API 探测]")
            try:
                arr = json.loads(text)
            except Exception:
                arr = []
            for it in arr:
                log(f"  cid={it.get('cid')} combo={it.get('combo')} status={it.get('status')}")
                log(f"    {str(it.get('body',''))[:260]}")
            return self._json({"ok": True})

        if kind == "docurls":
            (CAPS / f"docurls_{stamp}.json").write_text(text, encoding="utf-8")
            try:
                arr = json.loads(text)
            except Exception:
                arr = []
            log(f"\n[收到文档直链] {len(arr)} 个")
            for it in arr[:40]:
                log("   " + str(it.get("title", ""))[:42] + "  ->  " + str(it.get("url", ""))[:90])
            return self._json({"ok": True})

        if kind == "beat":
            log(f"[心跳] {data.get('text', '')}  {data.get('url', '')[:80]}")
            return self._json({"ok": True})

        if kind == "audio":
            (CAPS / f"audio_{stamp}.json").write_text(
                json.dumps({k: v for k, v in data.items() if k != "html"},
                           ensure_ascii=False, indent=2), encoding="utf-8")
            pt = data.get("pageText") or ""
            if pt:
                (CAPS / f"audiopage_{stamp}.txt").write_text(pt, encoding="utf-8")
            ah = data.get("html") or ""
            if ah:
                (CAPS / f"audiopage_{stamp}.html").write_text(ah, encoding="utf-8")
            urls = data.get("audioUrls") or []
            log(f"\n[收到音频页] 地址 {len(urls)} 个 / 文本 {len(pt)} 字 / html {len(ah)} 字  {data.get('audioName', '')}")
            if pt:
                log("-" * 60)
                log(pt[:500])
                log("-" * 60)
            if urls:
                log("       抓到地址，开始下载转写")
                threading.Thread(target=handle_audio, args=(urls, data.get("audioName", "")),
                                 daemon=True).start()
            else:
                log("       ⚠️ 没抓到音频地址，页面内容已存档，需要分析")
            return self._json({"ok": True})

        text = data.get("text") or ""
        html = data.get("html") or ""

        if kind == "courseware":
            (CAPS / f"courseware_{stamp}.txt").write_text(text, encoding="utf-8")
            if html:
                (CAPS / f"courseware_{stamp}.html").write_text(html, encoding="utf-8")
            with _lock:
                STATE["courseware"] = text
                STATE["courseware_at"] = time.time()
            log(f"\n[收到课件] {len(text)} 字  {data.get('url', '')[:90]}")
            log("-" * 60)
            log(text[:700])
            log("-" * 60)
            with _lock:
                lq = STATE.get("last_quiz")
            if lq:
                log("[课件] 用课件原文重答刚才那份卷…")
                threading.Thread(target=solve, args=lq, daemon=True).start()
            return self._json({"ok": True})

        if kind == "score":
            (CAPS / f"score_{stamp}.txt").write_text(text, encoding="utf-8")
            if html:
                (CAPS / f"score_{stamp}.html").write_text(html, encoding="utf-8")
            log(f"\n[收到成绩页] {len(text)} 字（只存档）")
            m = re.search(r"本次得分为：([\d.]+)/([\d.]+)", text)
            if m:
                log(f"           本次得分 {m.group(1)} / {m.group(2)}")
            return self._json({"ok": True})

        if kind == "filled":
            snap = data.get("snapshot") or []
            empty = data.get("empty") or []
            multi = data.get("multi") or []
            mism = data.get("mismatched") or []
            (CAPS / f"filled_{stamp}.json").write_text(
                json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            log("\n[填涂自检]")
            for s in snap:
                sel = "".join(s.get("selected") or []) or (s.get("text") or "(空)")
                flag = ""
                if s.get("no") in empty:
                    flag = "  ⚠️ 未填"
                elif s.get("no") in multi:
                    flag = "  ⚠️ 多选"
                elif s.get("no") in mism:
                    flag = "  ⚠️ 与答案不符"
                log(f"  第{s.get('no'):>2}题 -> {sel}{flag}")
            if empty or multi or mism:
                log(f"  ❌ 异常：未填{empty} 多选{multi} 不符{mism}")
            else:
                log(f"  ✅ 全部 {len(snap)} 题填写正确")
            return self._json({"ok": True})

        # 默认：quiz
        quiz_id = str(data.get("quizId") or "")
        (CAPS / f"capture_{stamp}.txt").write_text(
            f"URL: {data.get('url', '')}\nTAG: {data.get('tag', '')}\nTIME: {data['received_at']}\n"
            f"LEN: {len(text)}\n" + "=" * 60 + "\n" + text, encoding="utf-8")
        if html:
            (CAPS / f"capture_{stamp}.html").write_text(html, encoding="utf-8")
        (CAPS / "latest.json").write_text(
            json.dumps({k: v for k, v in data.items() if k != "html"},
                       ensure_ascii=False, indent=2), encoding="utf-8")

        log(f"\n[收到题目] {len(text)} 字  quiz={quiz_id}")
        if "quizscore" in (data.get("url") or ""):
            log("[收到题目] 成绩页，不重算")
            return self._json({"ok": True})

        with _lock:
            STATE["last_quiz"] = (text, quiz_id, data.get("url", ""))
        if len(text) > 150:
            threading.Thread(target=solve, args=(text, quiz_id, data.get("url", "")),
                             daemon=True).start()
        return self._json({"ok": True})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    log("=== MOOC 全自动收集器 v3.2 ===")
    log(f"上报: http://127.0.0.1:{PORT}/capture")
    log(f"答案: http://127.0.0.1:{PORT}/answers?quiz=<id>")
    log("规则：含听力/填空的卷，没有音频转写或课件原文就不发布答案")
    log("Ctrl+C 退出\n")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
