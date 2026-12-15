"""带证据校验的作答器。

规则（用户明确要求）：
  1. 每道题的答案必须给出一段「原文引文」
  2. 引文必须能在素材（音频转写 / 课件 Script）里原样找到
  3. 找不到 → 该题不填，标记为「无法确认」，交给用户自己做
"""
import re

PROMPT = """你是严谨的英语测评助教。用户提供两类内容：
【素材】来自课程音频转写或课件对话原文
【题目】测验页面上的题目

请对**每一道题**作答，并严格按下面格式输出，不要寒暄：

[n] 答: X
据: "原文里连续出现的一段英文（6~30 词）"

硬性要求：
- 【据】必须是从【素材】里**原样摘取的连续片段**，用于证明这个答案。不要改写、不要翻译、不要拼接。
- 如果素材里根本找不到能证明该题的依据，就写：
  [n] 答: ?
  据: NA
- 判断题的【据】要能支持 T 或 F；找不到就 NA。
- 填空题的答案必须是素材原文里出现过的那几个词，不要换同义词、不要改词形。
- 最后单独一行输出：QUICK_ANSWERS: 1:X 2:Y ...
  其中无法确认的题写 ?（例：3:? ）

不要输出多余的开场白或总结。"""


def build_prompt(quiz_text, transcript, courseware):
    parts = []
    if transcript:
        parts.append("【素材·音频转写】\n" + transcript)
    if courseware:
        parts.append("【素材·课件对话原文】\n" + courseware[:40000])
    source = "\n\n".join(parts) if parts else "（无素材）"
    return PROMPT + "\n\n" + "=" * 30 + "\n" + source + "\n\n" + "=" * 30 + "\n【题目】\n" + quiz_text


def _norm(s):
    s = (s or "").lower()
    s = s.replace("’", "'").replace("“", '"').replace("”", '"')
    s = s.replace("-", " ").replace("—", " ")
    s = re.sub(r"[^a-z0-9'\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def parse_answer_with_evidence(text):
    """返回 {num: {ans, quote}}"""
    out = {}
    cur = None
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        m = re.match(r"^\[(\d{1,3})\]\s*", s)
        if m:
            cur = int(m.group(1))
            out.setdefault(cur, {"ans": "", "quote": ""})
            rest = s[m.end():]
            ma = re.match(r"答\s*[:：]\s*(.+)", rest)
            if ma:
                out[cur]["ans"] = ma.group(1).strip()
            continue
        if cur is None:
            continue
        ma = re.match(r"答\s*[:：]\s*(.+)", s)
        if ma:
            out[cur]["ans"] = ma.group(1).strip()
            continue
        mq = re.match(r"据\s*[:：]\s*(.+)", s)
        if mq:
            out[cur]["quote"] = mq.group(1).strip()
            continue
    return out


def verify(items, source_text):
    """逐题校验引文是否真的出现在素材里。

    返回 (verified: dict, rejected: dict)
    """
    src = _norm(source_text)
    verified, rejected = {}, {}

    for num, it in sorted(items.items()):
        ans = (it.get("ans") or "").strip()
        quote = (it.get("quote") or "").strip().strip('"').strip("“”")

        if not ans or ans in ("?", "？", "NA"):
            rejected[num] = "未作答/模型自认不确定"
            continue
        if not quote or quote.upper() == "NA":
            rejected[num] = "没有给出原文依据"
            continue
        q = _norm(quote)
        if len(q) < 8:
            rejected[num] = "依据过短，无法核对"
            continue
        if q not in src:
            rejected[num] = "依据在素材里找不到（疑似编造）"
            continue
        verified[num] = ans

    return verified, rejected
