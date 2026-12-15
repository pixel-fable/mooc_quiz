#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
watch_ai.py —— Windows 11 本地终端：监听剪贴板里的 MOOC 全卷题面 -> 调 DeepSeek 出答案

设计要点（对照原版修掉的问题）：
  1. 不再依赖 openai SDK：SDK 在部分 Windows 环境会走 schannel/证书链失败（实测
     "基础连接已经关闭 / SEC_E_NO_CREDENTIALS"），这里直接用标准库 urllib 发 HTTPS。
     需要代理时自动读 HTTPS_PROXY / ALL_PROXY，无代理则直连（本机实测直连可用）。
  2. 去重用两份指纹：MD5(去空白原文) + 正文指纹（去掉页眉页脚/“第 x 屏题面”后）。
     防止 MONITOR 模式下同一份题多重写、或只有页脚不同的内容被重复请求。
  3. 任何 HTTP 错误/超时/空回复都不会让监听循环退出，也不会把 last_seen 提前更新；
     失败时允许 10 秒后对同一份内容重试一次。
  4. 答案解析同时支持单选(1:C)、多选(1:AC)、判断(T/F)、填空题(Q3=答案)，
     紧凑串统一输出 QUICK_ANSWERS: 1:C 2:D 3:A、4:AC ...
  5. 所有落盘都是“写临时文件 + os.replace”，不会出现半截 JSON。
  6. --dry-run 只用内置样例题面走完整链路、不读剪贴板，便于离线验证。

用法：
  python watch_ai.py                 # 启动监听（默认）
  python watch_ai.py --once          # 只处理当前剪贴板一次然后退出
  python watch_ai.py --dry-run       # 内置样例题目跑一遍，验证 API/解析/落盘
  python watch_ai.py --inbox a.txt b.txt   # 直接处理指定文件（推荐，最稳）
  python watch_ai.py --no-clipboard  # 不读剪贴板，只处理 --inbox
  python watch_ai.py --multi-check   # 多选只勾第一个字母（默认开启，单选用不到）
  python watch_ai.py --model deepseek-chat

环境变量（都可选）：
  DEEPSEEK_API_KEY   默认不内置 key；请设置环境变量 DEEPSEEK_API_KEY
  HTTPS_PROXY        例：http://127.0.0.1:7890
  MOOC_OUTPUT_DIR    输出目录，默认 = 脚本所在目录
"""

import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional

# ----------------------------------------------------------------------------
# 配置
# ----------------------------------------------------------------------------
DEFAULT_API_KEY = ""  # public release does not embed keys; use DEEPSEEK_API_KEY
API_KEY = (os.getenv("DEEPSEEK_API_KEY") or DEFAULT_API_KEY).strip()
BASE_URL = "https://api.deepseek.com"
CHAT_URL = BASE_URL + "/chat/completions"
MODEL = "deepseek-chat"

OUT_DIR = Path(os.getenv("MOOC_OUTPUT_DIR") or Path(__file__).resolve().parent)
MAX_CHARS = 60000          # 20 道题的题面通常 < 8000 字，这里留足余量
RETRY_TIMES = 3            # 单次请求内重试次数（429/5xx/超时/连接错误）
FAIL_RETRY_DELAY = 10      # 失败后同内容再次尝试的间隔（秒）
POLL_INTERVAL = 1.0        # 剪贴板轮询间隔（秒）
WRITE_SETTLE = 0.35        # 剪贴板连续稳定多久才认为“写完了”（秒，防油猴分段写）

SYSTEM_PROMPT = """你是一名严谨的英语测评助教。用户会粘贴一份 MOOOC 在线测验的全卷题面（逐题翻页抓取，题面里含“第 x 屏题面”分隔符、重复的页眉页脚、导航按钮文字，也可能有重复题）。
请严格按下列规则作答，不要输出开场白、寒暄或结束语：

1. 按真实题号整理题目：题号优先取题面里的编号；若无编号，按出现顺序编号。删掉页眉页脚、按钮文字、“题目 x/20”、重复题面。
2. 每题输出三行，格式严格如下（字母大写、不换行）：
   [n] 题干前 40 字以内摘要
   答: X        ← 单选题写一个字母；多选题按字母顺序连写，如 ABD；判断题写 T 或 F；填空题写答案原文
   由: 不超过 20 字的中文理由
3. 如果题面包含“答题结果 / 我的答案 / 正确答案 / 对错 / 得分”等已提交后的反馈，以页面上的“正确答案”为准，不要自己重做。
4. 全部题目输出完后，最后单独一行输出紧凑答案串，格式严格：
   QUICK_ANSWERS: 1:C 2:D 3:A、4:AC ...
   （多选题连写字母；判断题写 T/F；填空题写 5=xxx，答案里不能含空格，用 - 代替）
5. 任何题都不要留空、不要写“不确定”；必须给出唯一答案。"""


# ----------------------------------------------------------------------------
# 数据模型
# ----------------------------------------------------------------------------
@dataclass
class Answer:
    num: int
    ans: str = ""            # 规范化后：单选题=A/B/C/D，多选=ACD，判断=T/F，填空=原文
    raw: str = ""            # 模型原始输出
    reason: str = ""
    kind: str = "choice"     # choice / multi / bool / fill
    extra: dict = field(default_factory=dict)


# ----------------------------------------------------------------------------
# 工具函数
# ----------------------------------------------------------------------------
_WS = re.compile(r"\s+")
_SEP = re.compile(r"^\s*=+\s*$")
_SCREEN_TAG = re.compile(r"^【第\s*\d+\s*屏题面】\s*$", re.M)
_STAMPS = re.compile(r"第\s*\d+\s*/\s*\d+\s*题|题目\s*\d+\s*/\s*\d+|上一题|下一题|提交|保存|重答|计时|剩余")
_HEADER_LINE = re.compile(
    r"^(?:—{2,}|={2,}|【[^】]*】|第\s*\d+\s*屏|题\s*\d+\s*/\s*\d+|\d+\s*/\s*\d+\s*题|"
    r".*(?:单元测试|单元测验|章节测验|开始测试|限时|本次成绩|答题记录).*)$"
)


def log(msg: str = "") -> None:
    print(msg, flush=True)


def norm_ws(text: str) -> str:
    return _WS.sub(" ", (text or "").replace("\ufeff", "").replace("\u200b", "")).strip()


def md5(text: str) -> str:
    return hashlib.md5(text.encode("utf-8", "replace")).hexdigest()


def content_fingerprint(text: str) -> str:
    """去掉页眉页脚、屏号、导航词后的正文指纹——只有正文变了才算新内容。"""
    lines = []
    for ln in (text or "").splitlines():
        s = ln.strip()
        if not s or _SEP.match(s) or _SCREEN_TAG.match(s) or _HEADER_LINE.match(s):
            continue
        # 形如 “第 3 屏题面” 或 “题目 3/20” 单独一行时丢弃
        if re.fullmatch(r"第\s*\d+\s*屏.*|题目\s*\d+\s*/\s*\d+", s):
            continue
        lines.append(s)
    body = "".join(lines)
    body = _STAMPS.sub("", body)
    return md5(body)


def looks_like_questions(text: str) -> bool:
    """宽松但有效的判定：中文题面 / 英文题面 / 有编号选项 都算。"""
    if not text or len(text.strip()) < 40:
        return False
    if "QUICK_ANSWERS:" in text or '"quick_answers"' in text:
        return False  # 自己写出去的东西，防自激
    t = text
    score = 0
    if re.search(r"【第\s*\d+\s*屏题面】", t):
        score += 3                       # 油猴脚本自己的标记，强信号
    if re.search(r"(?m)^\s*[A-Da-d]\s*[\.、．\):：]", t):
        score += 2                       # 至少一行选项
    if re.search(r"(单选|多选|判断|填空|question|Question|QUESTION)", t):
        score += 1
    if re.search(r"\?|？", t):
        score += 1
    if re.search(r"(?m)^\s*\d+\s*[\.、．\)]", t):
        score += 1                       # 题号行
    if re.search(r"上一题|下一题|题目\s*\d+\s*/\s*\d+", t):
        score += 1
    return score >= 3


def atomic_write(path: Path, data: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def load_api_key(cli_key: Optional[str]) -> str:
    key = (cli_key or os.getenv("DEEPSEEK_API_KEY") or DEFAULT_API_KEY or "").strip()
    if not key or key.startswith("sk-这里"):
        raise SystemExit(
            "[配置错误] 未找到 DeepSeek API Key。\n"
            "  设置环境变量：setx DEEPSEEK_API_KEY \"sk-xxxx\"  （重开终端生效）\n"
            "  或启动时加参数：python watch_ai.py --api-key sk-xxxx"
        )
    return key


# ----------------------------------------------------------------------------
# DeepSeek 调用（标准库 urllib，带重试与代理）
# ----------------------------------------------------------------------------
def _build_opener():
    proxy = os.getenv("HTTPS_PROXY") or os.getenv("https_proxy") or os.getenv("ALL_PROXY")
    if proxy:
        return urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": proxy, "https": proxy})
        ), f"代理 {proxy}"
    return urllib.request.build_opener(), "直连"


def ask_deepseek(questions_text: str, api_key: str, model: str = MODEL,
                 temperature: float = 0.0, max_tokens: int = 4096,
                 served: Optional[dict] = None) -> str:
    body = json.dumps({
        "model": model,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": questions_text[:MAX_CHARS]},
        ],
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": False,
    }).encode("utf-8")

    opener, route = _build_opener()
    last_err = None
    for attempt in range(1, RETRY_TIMES + 1):
        req = urllib.request.Request(
            CHAT_URL,
            data=body,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "mooc-watch-ai/1.0",
            },
            method="POST",
        )
        try:
            with opener.open(req, timeout=120) as resp:
                payload = json.loads(resp.read().decode("utf-8", "replace"))
            content = (payload.get("choices") or [{}])[0].get("message", {}).get("content") or ""
            content = content.strip()
            if not content:
                raise RuntimeError("API 返回空内容")
            usage = payload.get("usage") or {}
            if served is not None:
                served["served_model"] = payload.get("model", model)
            log(f"[API] {payload.get('model', model)} 完成，"
                f"tokens={usage.get('prompt_tokens', '?')}+{usage.get('completion_tokens', '?')}（{route}）")
            return content
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
            last_err = f"HTTP {e.code}: {detail}"
            if e.code in (401, 403):
                break                       # 鉴权错，重试无意义
            wait = 2 ** attempt if e.code == 429 else attempt * 2
        except Exception as e:              # 超时、断连、TLS、JSON
            last_err = f"{type(e).__name__}: {e}"
            wait = attempt * 2
        log(f"[API] 第 {attempt}/{RETRY_TIMES} 次失败：{last_err}")
        if attempt < RETRY_TIMES:
            time.sleep(wait)
    raise RuntimeError(f"DeepSeek 请求最终失败：{last_err}")


# ----------------------------------------------------------------------------
# 答案解析
# ----------------------------------------------------------------------------
_LINE_LETTER = re.compile(r"^\s*(?:\*\*)?\s*(?:答案|答|Answer|ANS)\s*[:：=]\s*(?:\*\*)?\s*(.+?)\s*$", re.I)
_LINE_REASON = re.compile(r"^\s*(?:理由|由|Reason)\s*[:：]\s*(.*)$", re.I)
_LINE_HEAD = re.compile(r"^\s*\[(\d{1,3})\]\s*(.*)$")
_QUICK = re.compile(r"QUICK_ANSWERS\s*[:：]\s*(.+)$", re.I)
_PAIR = re.compile(r"(\d{1,3})\s*[:：=]\s*([^\s，,；;]+)")
_PAIR_ALT = re.compile(r"(?:^|\s)(\d{1,3})\s*[\.．]\s*([A-Ha-h]{1,6}|[TtFf]|\S+)")  # “1.C 2.AB”


_ANS_PREFIX = re.compile(r"^\s*(?:\*\*)?\s*(?:答案|答|Answer|ANS|Ans)\s*[:：=]\s*(?:\*\*)?\s*", re.I)


def normalize_upper_letters(ans: str) -> str:
    """把 “a、c” / “A C” / “ac” 规范成按字母序去重的 “AC”。"""
    seen, out = set(), []
    for ch in (ans or "").upper():
        if "A" <= ch <= "H" and ch not in seen:
            seen.add(ch)
            out.append(ch)
    return "".join(sorted(out))


_OPT_PREFIX = re.compile(r"^\s*\(?([A-Ha-h])\)?\s*[\.、．\):：]\s*")
_TF_MAP = {"t": "T", "true": "T", "y": "T", "yes": "T", "对": "T", "正确": "T", "√": "T",
           "f": "F", "false": "F", "n": "F", "no": "F", "错": "F", "错误": "F", "×": "F", "x": "F"}


def clean_answer_cell(cell: str) -> str:
    """去掉 “答:” 前缀、加粗星号、“答案：” 等噪音。"""
    a = (cell or "").strip()
    a = a.replace("**", "").replace("`", "").strip()
    a = _ANS_PREFIX.sub("", a)
    return a.strip().strip("。.，,；;")


def normalize_answer(block_ans: str, stem_hint: str = "") -> Answer:
    raw = block_ans
    a = clean_answer_cell(block_ans)

    # 判断题优先（单词 True/False 不能被当成填空）
    if a.strip().lower() in _TF_MAP:
        return Answer(num=0, ans=_TF_MAP[a.strip().lower()], raw=raw, kind="bool")
    if a in ("√", "×"):
        return Answer(num=0, ans="T" if a == "√" else "F", raw=raw, kind="bool")

    # 选项之间只靠标点分隔、没有文字内容（“A、C”、“A；C”）——必须先于 _OPT_PREFIX 判断，
    # 否则 “、C” 会被当成第一个选项的说明文字吃掉
    if re.fullmatch(r"[A-Ha-h](?:\s*[、,，/;；]\s*[A-Ha-h])+", a):
        return Answer(num=0, ans=normalize_upper_letters(a), raw=raw, kind="multi")

    # “A. 选项原文” / “C、选项原文” → 取字母（多选题给出多个时全取）
    m = _OPT_PREFIX.match(a)
    if m and len(a) > 1:
        letters = [m.group(1).upper()]
        rest = a[m.end():]
        # 只把紧邻的 “X. ” 段当成下一个选项；遇到 “C、going” 这类说明文字即停
        while True:
            m2 = re.match(r"^([A-Ha-h])\s*[\.、．\):：]\s*(?=\S)", rest)
            if not m2:
                break
            letters.append(m2.group(1).upper())
            rest = rest[m2.end():]
        # 选项之间只靠标点分隔、没有文字内容（“A、C”、“A；C”）——必须先于 _OPT_PREFIX 判断，
        # 否则 “、C” 会被当成第一个选项的说明文字吃掉
        if re.fullmatch(r"[A-Ha-h](?:\s*[、,，/;；]\s*[A-Ha-h])+", a):
            return Answer(num=0, ans=normalize_upper_letters(a), raw=raw, kind="multi")
        return Answer(num=0, ans=letters[0], raw=raw, kind="choice")

    # “C” / “c” / “选项C” / “(C)”
    m = re.fullmatch(r"(?:选项)?\s*[（(]?([A-Ha-h])[)）]?", a)
    if m:
        return Answer(num=0, ans=m.group(1).upper(), raw=raw, kind="choice")

    # “A、C” / “A, C” / “A和C” / “AC” / “ACD”
    if re.fullmatch(r"[A-Ha-h](?:\s*(?:,|，|、|/|和|and|\+|&)\s*[A-Ha-h])+", a):
        return Answer(num=0, ans=normalize_upper_letters(a), raw=raw, kind="multi")
    if re.fullmatch(r"[A-Ha-h]{2,6}", a) and len(set(a.upper())) == len(a):
        return Answer(num=0, ans=normalize_upper_letters(a), raw=raw, kind="multi")

    # 填空 / 其他：保留原文，仅把空白换成 -（保证紧凑串可被空格切分）
    fill = re.sub(r"\s+", "-", a).strip("-")
    return Answer(num=0, ans=fill, raw=raw, kind="fill")


_HEAD_BRACKET = re.compile(r"^\s*\[(\d{1,3})\]\s*(.*)$")
_HEAD_DOT = re.compile(r"^\s*(\d{1,3})\s*[\.．、:：\)）]\s*(.*)$")
_HEAD_CJK = re.compile(r"^\s*第\s*(\d{1,3})\s*题\s*[:：\.．、]?\s*(.*)$")
_QUICK_CLEAN = re.compile(r"^(?:[`*_\-\s]+|```.*)$")


def _is_new_head(line: str):
    for pat in (_HEAD_BRACKET, _HEAD_DOT, _HEAD_CJK):
        m = pat.match(line)
        if m:
            return int(m.group(1)), m.group(2)
    return None


_TYPE_CELLS = ("单选", "多选", "判断", "填空", "题型", "类型", "choice", "multi", "fill", "bool")


def _pick_ans_cell(cells: List[str]) -> int:
    """表格里找“答案”单元格的下标（兼容 |1|答|B|理由| 和 |1|单选|B|理由|）。"""
    for i, c in enumerate(cells):
        if any(k in c for k in _TYPE_CELLS):
            return min(i + 1, len(cells) - 1)
    return 2 if len(cells) >= 3 else 1


def parse_answer_blocks(text: str) -> List[Answer]:
    """解析模型输出。支持：
       [1] 摘要 / 答: B / 由: ...
       | 1 | 答 | B | 理由 |     （markdown 表格）
       1. Answer: B
    """
    answers: List[Answer] = []
    cur_num: Optional[int] = None
    cur_stem = ""
    last: Optional[Answer] = None
    td_col = {"ans": 2, "reason": 3}   # markdown 表格列号（题号 | 类型 | 答案 | 理由）

    for raw_line in text.splitlines():
        line = raw_line.rstrip()
        s = line.strip()
        if not s or _QUICK_CLEAN.match(s) or s.upper().strip("*` ").startswith("QUICK_ANSWERS"):
            continue

        # 表头：题号|类型|答案|理由 —— 先定位列，避免“单选”被当成答案
        if "|" in s and re.search(r"题号|序号|编号", s):
            for i, c in enumerate([x.strip() for x in s.strip("|").split("|")]):
                if c in ("答题", "答案", "答", "Answer"):
                    td_col["ans"] = i
                elif c in ("理由", "解析", "说明", "Reason"):
                    td_col["reason"] = i
            if re.search(r"答案|答题|答", s):
                continue

        # markdown 表格行：| 1 | 答 | B | 理由 |
        if "|" in s:
            cells = [c.strip() for c in s.strip("|").split("|")]
            if len(cells) >= 3 and re.fullmatch(r"\d{1,3}", cells[0]):
                num = int(cells[0])
                ai = td_col["ans"] if td_col["ans"] < len(cells) else _pick_ans_cell(cells)
                ans = normalize_answer(cells[ai], " ".join(cells))
                ans.num = num
                ri = td_col["reason"]
                if ri < len(cells):
                    ans.reason = cells[ri].strip()
                if ans.ans:
                    answers.append(ans)
                    last, cur_num, cur_stem = ans, num, " ".join(cells)
            continue

        head = _is_new_head(line)
        if head:
            cur_num, cur_stem = head
            if _LINE_LETTER.match(cur_stem):
                ans = normalize_answer(cur_stem, "")
                ans.num = cur_num
                answers.append(ans)
                last = ans
            else:
                last = None
            continue

        m_ans = _LINE_LETTER.match(line)
        if m_ans and cur_num is not None:
            ans = normalize_answer(m_ans.group(1), cur_stem)
            ans.num = cur_num
            answers.append(ans)
            last = ans
            continue

        m_rsn = _LINE_REASON.match(line)
        if m_rsn and last is not None and last.num == cur_num:
            last.reason = m_rsn.group(1).strip()
            continue

        # 兜底：题头之后紧跟一行裸答案（如 “C” / “AC” / “答: B”），但不像句子
        if (last is None or last.num != cur_num) and cur_num is not None:
            probe = clean_answer_cell(s)
            if probe and (len(probe) <= 3 or _LINE_LETTER.match(s)) and not re.search(r"[a-z]{5,}", probe if len(probe) > 3 else "") and not _is_new_head(s):
                ans = normalize_answer(s, cur_stem)
                if ans.ans:
                    ans.num = cur_num
                    answers.append(ans)
                    last = ans

    seen, out = set(), []
    for a in answers:
        if a.num in seen:
            continue
        seen.add(a.num)
        out.append(a)
    out.sort(key=lambda x: x.num)
    return out


def format_quick(num: int, ans: str, kind: str) -> str:
    if kind in ("choice", "multi", "bool"):
        return f"{num}:{ans}"
    return f"{num}={ans}"


def parse_quick_block(extra: str) -> dict:
    """解析 QUICK_ANSWERS 串为 {num: Answer}；逗号/顿号/分号都当分隔符。"""
    extra = extra.replace("，", " ").replace("、", " ").replace("；", " ").replace(";", " ") \
                 .replace(",", " ").replace("|", " ")
    found: dict = {}

    def take(n: int, val: str) -> None:
        if n in found:
            return
        val = val.strip("`*。.")
        if not val:
            return
        a = normalize_answer(val)
        if not a.ans:
            return
        a.num = n
        found[n] = a

    for m in _PAIR.finditer(extra):
        take(int(m.group(1)), m.group(2))
    if not found:   # 形如 “1.C 2.AB”
        for m in _PAIR_ALT.finditer(extra):
            take(int(m.group(1)), m.group(2))
    return found


def merge_answers(blocks: List[Answer], quick: dict, expected: Optional[int]) -> List[Answer]:
    merged: dict = {}
    for a in blocks:
        if a.ans:
            merged[a.num] = a
    for n, a in quick.items():
        if n not in merged or not merged[n].ans:
            merged[n] = a
        elif merged[n].ans.upper() != a.ans.upper() and a.kind in ("choice", "multi", "bool"):
            merged[n].extra["quick_conflict"] = a.ans   # 冲突时以逐题为准，留痕
    out = [merged[k] for k in sorted(merged)]
    if expected:
        have = {a.num for a in out}
        missing = [i for i in range(1, expected + 1) if i not in have]
        if missing:
            log(f"[警告] 预期 {expected} 题，模型只给了 {len(out)} 题，缺：{missing}")
    return out


def parse_model_output(text: str):
    """返回 (逐题解析, 合并后的最终答案)。"""
    blocks = parse_answer_blocks(text)
    quick: dict = {}
    m = _QUICK.search(text)
    if m:
        quick = parse_quick_block(m.group(1))
    top = max([a.num for a in blocks] + list(quick.keys()), default=0)
    expected = top if top and top <= len(blocks) + len(quick) else None
    final = merge_answers(blocks, quick, expected)
    return blocks, final


# ----------------------------------------------------------------------------# ----------------------------------------------------------------------------
# 落盘 / 报告
# ----------------------------------------------------------------------------
def count_questions(text: str) -> Optional[int]:
    """从题面里推断题数：优先 “题目 23/20”，其次 “第 N 屏题面” 的最大值。"""
    m = re.search(r"题目\s*(\d+)\s*/\s*(\d+)", text)
    if m:
        return int(m.group(2))
    screens = [int(x) for x in re.findall(r"【第\s*(\d+)\s*屏题面】", text)]
    return max(screens) if screens else None


def strip_quick_line(text: str) -> str:
    """去掉模型自己那行 QUICK_ANSWERS，避免文件里出现两条（一条是解析后规范化的）。"""
    return "\n".join(ln for ln in text.splitlines()
                     if not ln.strip().strip("*` ").upper().startswith("QUICK_ANSWERS")).strip()


def save_outputs(questions: str, model_text: str, final: List[Answer], state: Optional[dict] = None) -> dict:
    state = state or {}
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    quick_str = " ".join(format_quick(a.num, a.ans, a.kind) for a in final)

    answer_txt = (
        f"# DeepSeek 作答 —— {time.strftime('%Y-%m-%d %H:%M:%S')}\n"
        f"# 题数：{len(final)}\n\n"
        f"{strip_quick_line(model_text)}\n\n"
        f"QUICK_ANSWERS: {quick_str}\n"
    )
    atomic_write(OUT_DIR / "last_answer.txt", answer_txt)

    payload = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "model": MODEL,
        "served_model": state.get("served_model", ""),
        "question_count": len(final),
        "quick_answers": quick_str,
        "quick_answers_pairs": {str(a.num): a.ans for a in final},
        "answers": [
            {"num": a.num, "answer": a.ans, "kind": a.kind,
             "reason": a.reason, **({"notes": a.extra} if a.extra else {})}
            for a in final
        ],
        "question_fingerprint": md5(norm_ws(questions)),
    }
    atomic_write(OUT_DIR / "answers.json", json.dumps(payload, ensure_ascii=False, indent=2))
    return payload


def print_report(final: List[Answer]) -> None:
    log("-" * 60)
    for a in final:
        tag = {"choice": "", "multi": "[多选]", "bool": "[判断]", "fill": "[填空]"}[a.kind]
        log(f"  {a.num:>2}. {a.ans:<6} {tag} {a.reason}")
    log("-" * 60)


# ----------------------------------------------------------------------------
# 处理一份题面
# ----------------------------------------------------------------------------
def process(questions: str, api_key: str, model: str, state: dict) -> bool:
    fp = md5(norm_ws(questions))
    if state.get("done_fp") == fp:
        log("[跳过] 这份题面已经答过（内容指纹相同）")
        return False
    if state.get("fail_fp") == fp and time.time() - state.get("fail_at", 0) < FAIL_RETRY_DELAY:
        return False

    n_expect = count_questions(questions)
    log("=" * 60)
    log(f"[{time.strftime('%H:%M:%S')}] 检测到新题面：{len(questions)} 字符"
        + (f"，预计 {n_expect} 题" if n_expect else ""))
    try:
        text = ask_deepseek(questions, api_key, model, served=state)
    except Exception as e:
        state["fail_fp"], state["fail_at"] = fp, time.time()
        log(f"[失败] {e}\n       已保留，{FAIL_RETRY_DELAY}s 后若内容未变化会自动重试。")
        return False

    blocks, final = parse_model_output(text)
    if not final:
        state["fail_fp"], state["fail_at"] = fp, time.time()
        log("[失败] 模型输出里没解析出任何答案，原文已存 last_raw.txt")
        atomic_write(OUT_DIR / "last_raw.txt", text)
        return False

    payload = save_outputs(questions, text, final, state)
    print_report(final)
    log(f"[完成] {len(final)} 题已写入 last_answer.txt / answers.json")
    log(f"QUICK_ANSWERS: {payload['quick_answers']}")
    log("→ 把上面这串粘进油猴面板（可整体粘贴，脚本会自动提取 1:C 2:D ...），")
    log("  再点【自动勾选整卷（不提交）】；最后人工核对再点页面上的提交按钮。\n")
    state["done_fp"] = fp
    state.pop("fail_fp", None)
    return True


# ----------------------------------------------------------------------------
# 剪贴板
# ----------------------------------------------------------------------------
def looks_like_complete(text: str) -> bool:
    """判断剪贴板内容是否“写完”——半截题面（最后一屏没有选项行）不算完。"""
    if not text:
        return False
    body = text.rstrip()
    if not body:
        return False
    last_screen = body.split("====================")[-1]
    if re.search(r"【第\s*\d+\s*屏题面】", body):
        # 油猴脚本的完整输出：最后一屏必须有至少一行选项，否则视为还没写完
        if not re.search(r"(?m)^\s*[A-Ha-h]\s*[\.、．\):：]", last_screen):
            return False
    elif len(body) < 60:
        return False
    return True


def read_clipboard() -> str:
    try:
        import pyperclip
        return pyperclip.paste() or ""
    except Exception:
        pass
    try:  # Windows 自带 ctypes 兜底，pyperclip 不可用时仍能工作
        import ctypes
        from ctypes import wintypes
        CF_UNICODETEXT = 13
        user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
        if not user32.OpenClipboard(None):
            return ""
        try:
            if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
                return ""
            h = user32.GetClipboardData(CF_UNICODETEXT)
            if not h:
                return ""
            p = kernel32.GlobalLock(h)
            try:
                return ctypes.wstring_at(p)
            finally:
                kernel32.GlobalUnlock(h)
        finally:
            user32.CloseClipboard()
    except Exception as e:
        log(f"[剪贴板] 读取失败：{e}")
        return ""


def clipboard_stable_snapshot(prev: str) -> str:
    """连续两次读到相同内容才算写完（防油猴分段写入剪贴板 / 半截内容）。"""
    cur = read_clipboard()
    if cur == prev:
        return cur
    for _ in range(8):                 # 最多等 8 * WRITE_SETTLE ≈ 3s
        time.sleep(WRITE_SETTLE)
        again = read_clipboard()
        if again == cur and looks_like_complete(cur):
            return cur
        cur = again
    return cur


# ----------------------------------------------------------------------------
# 入口
# ----------------------------------------------------------------------------
DRY_RUN_SAMPLE = """【第 1 屏题面】
题目 1/4
1. She ______ to the gym every morning before work.
A. go
B. goes
C. going
D. gone
上一题
下一题

========================

【第 2 屏题面】
题目 2/4
2. Which of the following sentences is grammatically CORRECT? (多选)
A. He don't like coffee.
B. They are watching TV.
C. I have finished my homework.
D. She goes to school by bus.
上一题
下一题

========================

【第 3 屏题面】
题目 3/4
3. The opposite of "ancient" is ______.
A. modern
B. old
C. rare
D. distant

========================

【第 4 屏题面】
题目 4/4
4. 【判断题】Water boils at 100°C at sea level.
A. True
B. False
上一题
提交
"""


def main() -> None:
    ap = argparse.ArgumentParser(description="MOOC 剪贴板监听 + DeepSeek 自动作答")
    ap.add_argument("--api-key")
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--once", action="store_true", help="只处理当前剪贴板一次")
    ap.add_argument("--dry-run", action="store_true", help="用内置样例题面跑通全链路")
    ap.add_argument("--inbox", nargs="*", default=[], help="直接处理这些 .txt 文件")
    ap.add_argument("--no-clipboard", action="store_true", help="完全不读剪贴板")
    ap.add_argument("--only-clipboard", action="store_true", help="忽略 --inbox，只读剪贴板")
    ap.add_argument("--monitor", action="store_true",
                    help="极简模式：油猴脚本把剪贴板塞进这里的隐藏输入框，不占用剪贴板")
    args = ap.parse_args()

    api_key = load_api_key(args.api_key)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    log("=== MOOC 终端 DeepSeek 监听 v1.1 ===")
    log(f"输出目录：{OUT_DIR}")
    log("流程：油猴【自动翻页抓全卷】→ 本终端自动出答案 → 把 QUICK_ANSWERS 粘回油猴 → 自动勾选（不提交）\n")

    state: dict = {}

    if args.dry_run:
        process(DRY_RUN_SAMPLE, api_key, args.model, state)
        return

    jobs: List[str] = [str(Path(p)) for p in args.inbox]
    for p in jobs:
        try:
            process(Path(p).read_text(encoding="utf-8-sig", errors="replace"), api_key, args.model, state)
        except Exception as e:
            log(f"[跳过文件] {p}: {e}")
    if jobs and (args.only_clipboard is False and not args.once):
        # 处理完 inbox 后继续监听剪贴板（除非显式 --no-clipboard）
        if args.no_clipboard:
            return
    if args.no_clipboard:
        return

    if args.once:
        text = read_clipboard()
        if not text:
            log("[剪贴板] 为空")
        elif not looks_like_questions(text):
            log(f"[剪贴板] 有内容（{len(text)} 字符）但不像题面，未处理")
        else:
            process(text, api_key, args.model, state)
        return

    if args.monitor:
        run_monitor(api_key, args.model, state)
        return

    last_seen = ""
    try:
        log("[监听中] Ctrl+C 退出。若无反应，先确认油猴脚本写了剪贴板，或改用 --inbox 指定 txt 文件。")
        while True:
            cur = clipboard_stable_snapshot(last_seen)
            if cur != last_seen:
                last_seen = cur
                if looks_like_questions(cur):
                    process(cur, api_key, args.model, state)
                    state["fail_text"] = cur
            # 失败内容到点自动重试（仅当剪贴板仍是同一份原文）
            if (state.get("fail_fp") and state.get("fail_text") == last_seen
                    and time.time() - state.get("fail_at", 0) >= FAIL_RETRY_DELAY):
                process(last_seen, api_key, args.model, state)
            time.sleep(POLL_INTERVAL)
    except KeyboardInterrupt:
        log("\n已手动停止监听。")


# ----------------------------------------------------------------------------
# --monitor 极简模式：不碰剪贴板
# 原理：油猴脚本在页面底部放一个「隐藏输入框」。它把题面写进输入框 -> 对输入框
# 派发一次 Ctrl+V（Python 模拟按键）-> 内部 input 事件把题面发到这里 -> 这里处理完
# 把答案写回输入框并同样派发 Ctrl+V -> 油猴把答案弹给用户。剪贴板全程无痕迹。
# ----------------------------------------------------------------------------
_MONITOR_PREFIX = "MOOCQ|"


def _monitor_paths() -> tuple:
    base = Path(os.getenv("TEMP") or os.getcwd()) / "mooc_quiz_monitor"
    return base, base / "in.txt"


def _send_paste_keys(btn_hwnd: int) -> None:
    """模拟一次 Ctrl+V（只在 Windows 上用；失败则安静降级为轮询）。"""
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.windll.user32
        user32.SetForegroundWindow(wintypes.HWND(btn_hwnd))
        user32.keybd_event(0x11, 0, 0, 0)          # Ctrl down
        user32.keybd_event(0x56, 0, 0, 0)          # V down
        user32.keybd_event(0x56, 0, 2, 0)          # V up
        user32.keybd_event(0x11, 0, 2, 0)          # Ctrl up
    except Exception as e:  # 目标窗口不在前台/权限不足等
        log(f"[monitor] 模拟按键失败（不影响，退化为轮询）：{e}")


def _read_and_clear(path: Path) -> List[dict]:
    if not path.exists():
        return []
    msgs: List[dict] = []
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return []
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith(_MONITOR_PREFIX):
            continue
        try:
            msgs.append(json.loads(line[len(_MONITOR_PREFIX):]))
        except Exception:
            continue
    try:
        path.write_text("", encoding="utf-8")
    except Exception:
        pass
    return msgs


def run_monitor(api_key: str, model: str, state: dict) -> None:
    base, inbox = _monitor_paths()
    base.mkdir(parents=True, exist_ok=True)
    inbox.write_text("", encoding="utf-8")
    outbox = base / "out.txt"
    log("=== 极简模式（--monitor）已启动：不占用剪贴板 ===")
    log(f"通信目录：{base}")
    log("在浏览器油猴面板里设置一次【输出框序号】后，点【① 抓全卷】即可全自动。Ctrl+C 退出。\n")
    log(f"[monitor] 监听中：{inbox}")

    while True:
        try:
            for msg in _read_and_clear(inbox):
                mtype = msg.get("type")
                if mtype == "pull":
                    # 油猴主动来取：把最近一次答案给它
                    ans = state.get("last_quick", "")
                    if ans:
                        outbox.write_text(json.dumps({"quick": ans}, ensure_ascii=False), encoding="utf-8")
                        _send_paste_keys(int(msg.get("btn") or 0))
                    continue
                if mtype != "questions":
                    continue
                text = msg.get("text") or ""
                if not looks_like_questions(text):
                    log(f"[monitor] 收到内容但不像题面（{len(text)} 字符），已忽略")
                    continue
                ok = process(text, api_key, model, state)
                if ok:
                    state["last_quick"] = state.get("last_quick", "")
                    # 从 answers.json 回读紧凑串，保证与落盘一致
                    try:
                        js = json.loads((OUT_DIR / "answers.json").read_text(encoding="utf-8"))
                        state["last_quick"] = js.get("quick_answers", "")
                    except Exception:
                        pass
                    outbox.write_text(json.dumps({"quick": state.get("last_quick", "")},
                                                 ensure_ascii=False), encoding="utf-8")
                    _send_paste_keys(int(msg.get("btn") or 0))
                    log("[monitor] 答案已写回页面输入框（油猴会弹给你）")
            time.sleep(0.25)
        except KeyboardInterrupt:
            log("\n已停止极简模式监听。")
            return


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # 顶层兜底：任何异常都不静默吞掉
        log(f"[致命错误] {type(exc).__name__}: {exc}")
        sys.exit(1)
