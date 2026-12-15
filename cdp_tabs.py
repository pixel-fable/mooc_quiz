"""CDP tab control: list / activate / read pages by URL, without cycling tabs.

Requires Edge started with:
    msedge.exe --remote-debugging-port=9222 --user-data-dir="<profile>"

Usage:
    py -3.13 -X utf8 cdp_tabs.py list
    py -3.13 -X utf8 cdp_tabs.py find quiz?id=
    py -3.13 -X utf8 cdp_tabs.py open 1258951475        # activate tab whose url contains this
    py -3.13 -X utf8 cdp_tabs.py text 1258951475        # dump page innerText to stdout
    py -3.13 -X utf8 cdp_tabs.py eval 1258951475 "document.title"
"""
import json
import sys
import urllib.request

BASE = "http://127.0.0.1:9222"


def _get(path):
    with urllib.request.urlopen(BASE + path, timeout=8) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def tabs():
    return [t for t in _get("/json/list") if t.get("type") == "page"]


def pick(needle):
    hits = [t for t in tabs() if needle in (t.get("url") or "")]
    if not hits:
        return None
    # prefer MOOC pages, then the most recently used-ish (first)
    return hits[0]


def cmd_ws(target, method, params=None):
    """Send a CDP command over websocket (needs the 'websocket-client' pkg)."""
    try:
        import websocket  # type: ignore
    except ImportError:
        print("need: py -3.13 -m pip install websocket-client")
        return None
    ws = websocket.create_connection(target["webSocketDebuggerUrl"], timeout=15)
    try:
        ws.send(json.dumps({"id": 1, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(ws.recv())
            if msg.get("id") == 1:
                return msg.get("result")
    finally:
        ws.close()


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 1
    action = sys.argv[1]

    if action == "list":
        ts = tabs()
        print(f"tabs: {len(ts)}")
        for i, t in enumerate(ts):
            title = (t.get("title") or "")[:60]
            print(f"  [{i}] {title}\n        {t.get('url')}")
        return 0

    if action == "find":
        needle = sys.argv[2] if len(sys.argv) > 2 else "icourse163"
        for t in tabs():
            if needle in (t.get("url") or ""):
                print(f"{t.get('title')}\n{t.get('url')}\nid={t.get('id')}")
        return 0

    if action in ("open", "text", "eval"):
        needle = sys.argv[2]
        t = pick(needle)
        if not t:
            print(f"no tab matching: {needle}")
            return 1
        print(f"target: {t.get('title')}\n        {t.get('url')}", file=sys.stderr)

        if action == "open":
            # bring the tab to front (raises the browser window too)
            try:
                urllib.request.urlopen(f"{BASE}/json/activate/{t['id']}", timeout=5).read()
                print("activated")
            except Exception as e:  # noqa: BLE001
                print(f"activate failed: {e}")
            return 0

        expr = "document.body.innerText" if action == "text" else sys.argv[3]
        res = cmd_ws(t, "Runtime.evaluate", {"expression": expr, "returnByValue": True})
        if res and "result" in res:
            print(res["result"].get("value"))
        else:
            print("no result")
        return 0

    print("unknown action")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
