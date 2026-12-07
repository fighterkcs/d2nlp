"""
voice-agent/api/index.py — Twilio voice webhook (Vercel Python serverless function, stdlib only).

The local SQL Analytics Agent places an outbound call with Twilio and points it here:

    POST /api/index?step=start&s=<state>    call answered → greet, ask question 1 (<Gather input="speech">)
    POST /api/index?step=answer&s=<state>   Twilio posts SpeechResult → save it, ask the next question or say goodbye
    GET  /  or /api/index                   health check

<state> is base64url JSON carried in the webhook URL (no server-side session needed):
    {"n": callee name, "q": [questions], "i": current index, "a": [answers so far], "r": retried?, "svc": Sync service SID, "doc": Sync document name}

Every answer is written to a Twilio Sync document so the local app can read the conversation back
(Vercel functions are stateless and the local app is not reachable from the internet).

Environment (Vercel project settings):
    TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN   required: Sync writes + request-signature validation
    CALL_VOICE      default Polly.Aditi      CALL_LANGUAGE   default en-IN
    ASSISTANT_INTRO default "this is the analytics assistant calling on behalf of your team"
"""
import base64
import hashlib
import hmac
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler
from xml.sax.saxutils import escape

ACCOUNT_SID = os.environ.get("TWILIO_ACCOUNT_SID", "")
AUTH_TOKEN = os.environ.get("TWILIO_AUTH_TOKEN", "")
VOICE = os.environ.get("CALL_VOICE", "Polly.Aditi")
LANGUAGE = os.environ.get("CALL_LANGUAGE", "en-IN")
INTRO = os.environ.get("ASSISTANT_INTRO", "this is the analytics assistant calling on behalf of your team")


# ── state in the URL ─────────────────────────────────────────────────────
def encode_state(state):
    raw = json.dumps(state, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_state(s):
    return json.loads(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)))


# ── Twilio request signature (X-Twilio-Signature) ────────────────────────
def signature_ok(url, params, signature):
    if not AUTH_TOKEN:
        return True  # not configured: accept (development only)
    data = url + "".join(k + params[k] for k in sorted(params))
    expected = base64.b64encode(hmac.new(AUTH_TOKEN.encode(), data.encode(), hashlib.sha1).digest()).decode()
    return hmac.compare_digest(expected, signature or "")


# ── Twilio Sync: the conversation record the local app reads ─────────────
def save_to_sync(state, status):
    if not (ACCOUNT_SID and AUTH_TOKEN and state.get("svc") and state.get("doc")):
        return
    payload = {"name": state.get("n", ""), "questions": state["q"], "answers": state["a"], "status": status}
    body = urllib.parse.urlencode({"Data": json.dumps(payload)}).encode()
    url = "https://sync.twilio.com/v1/Services/%s/Documents/%s" % (state["svc"], urllib.parse.quote(state["doc"]))
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Authorization", "Basic " + base64.b64encode(("%s:%s" % (ACCOUNT_SID, AUTH_TOKEN)).encode()).decode())
    req.add_header("Content-Type", "application/x-www-form-urlencoded")
    try:
        urllib.request.urlopen(req, timeout=5).read()
    except (urllib.error.URLError, TimeoutError) as e:  # never break the call because of logging
        print("Sync write failed:", e)


# ── TwiML ────────────────────────────────────────────────────────────────
def say(text):
    return '<Say voice="%s" language="%s">%s</Say>' % (VOICE, LANGUAGE, escape(text))


def ask(state, prefix=""):
    q = state["q"][state["i"]]
    action = "/api/index?" + urllib.parse.urlencode({"step": "answer", "s": encode_state(state)})
    return (
        '<Gather input="speech" action="%s" method="POST" language="%s" speechTimeout="auto" timeout="7" '
        'actionOnEmptyResult="true" profanityFilter="false">%s</Gather>'
    ) % (escape(action, {'"': "&quot;"}), LANGUAGE, say(prefix + q))


def twiml(*parts):
    return '<?xml version="1.0" encoding="UTF-8"?><Response>%s</Response>' % "".join(parts)


def start(state):
    name = state.get("n") or ""
    count = len(state["q"])
    greeting = "Hello%s! %s. I have %s for you." % (
        " " + name if name else "", INTRO[0].upper() + INTRO[1:], "a quick question" if count == 1 else "%d quick questions" % count)
    save_to_sync(state, "in-progress")
    return twiml(say(greeting), '<Pause length="1"/>', ask(state))


def answer(state, speech):
    speech = (speech or "").strip()
    if not speech and not state.get("r"):
        state["r"] = 1  # ask once more
        return twiml(ask(state, "Sorry, I didn't catch that. "))

    state["a"].append(speech or "(no answer)")
    state["r"] = 0
    state["i"] += 1
    done = state["i"] >= len(state["q"])
    save_to_sync(state, "completed" if done else "in-progress")

    if done:
        name = state.get("n") or ""
        return twiml(say("Thank you%s. I'll pass this on. Have a great day. Goodbye!" % (" " + name if name else "")), "<Hangup/>")
    return twiml(ask(state, "Thanks. Next question. "))


# ── Vercel entry point ───────────────────────────────────────────────────
class handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="text/xml"):
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send(200, json.dumps({"status": "ok", "service": "voice-agent", "syncConfigured": bool(ACCOUNT_SID and AUTH_TOKEN)}), "application/json")

    def do_POST(self):
        query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
        length = int(self.headers.get("Content-Length") or 0)
        # keep_blank_values: Twilio signs every parameter, including empty ones (e.g. SpeechResult="")
        params = dict(urllib.parse.parse_qsl(self.rfile.read(length).decode(), keep_blank_values=True)) if length else {}

        host = self.headers.get("x-forwarded-host") or self.headers.get("host", "")
        url = "https://%s%s" % (host, self.path)
        if not signature_ok(url, params, self.headers.get("X-Twilio-Signature")):
            return self._send(403, twiml(say("Sorry, this request could not be verified.")))

        try:
            state = decode_state(query.get("s", ""))
            state.setdefault("a", [])
            state.setdefault("i", 0)
            if not state.get("q"):
                raise ValueError("no questions")
        except Exception:
            return self._send(200, twiml(say("Sorry, something went wrong with this call. Goodbye."), "<Hangup/>"))

        if query.get("step") == "answer":
            return self._send(200, answer(state, params.get("SpeechResult")))
        return self._send(200, start(state))
