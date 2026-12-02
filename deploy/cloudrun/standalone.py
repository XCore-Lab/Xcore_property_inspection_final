"""HTTP Basic sign-in for the password-protected Cloud Run entry point."""
import base64
import binascii
import hashlib
import hmac
import html
import json
import os
import secrets
import time
from functools import lru_cache
from pathlib import Path
from urllib.parse import parse_qs

from google.api_core.exceptions import NotFound, PreconditionFailed
from google.cloud import storage
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import HTMLResponse, PlainTextResponse, RedirectResponse, Response

COOKIE = "__Host-assessment_session"
SESSION_SECONDS = 8 * 3600
WINDOW_SECONDS = 15 * 60
MAX_ATTEMPTS = 10


@lru_cache
def attempts_bucket():
    return storage.Client().bucket(os.environ["XCORE_TICKET_BUCKET"])


def reserve_attempt():
    """Reserve a password check across all instances before verifying credentials."""
    blob = attempts_bucket().blob("access-control/assessment-attempts.json")
    for _ in range(8):
        try:
            blob.reload()
            generation = int(blob.generation)
            attempts = json.loads(blob.download_as_bytes(if_generation_match=generation))
        except NotFound:
            generation, attempts = 0, []
        except PreconditionFailed:
            continue
        now = time.time()
        attempts = [t for t in attempts if t > now - WINDOW_SECONDS]
        if len(attempts) >= MAX_ATTEMPTS:
            return False
        try:
            blob.upload_from_string(json.dumps([*attempts, now]), if_generation_match=generation)
            return True
        except PreconditionFailed:
            continue
    return False


def local_destination(value):
    if not value.startswith("/") or value.startswith("//") or "\\" in value or any(ord(c) < 32 for c in value):
        return "/"
    return value


def sign_in_form(destination, message="", status=200):
    template = Path(__file__).with_name("login.html").read_text(encoding="utf-8")
    headers = {"Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"}
    if status == 429:
        headers["Retry-After"] = str(WINDOW_SECONDS)
    return HTMLResponse(template.replace("__MESSAGE__", html.escape(message))
                        .replace("__NEXT__", html.escape(destination, quote=True))
                        .replace("__GOOGLE_SIGN_IN__", html.escape(os.environ.get("XCORE_GOOGLE_SIGN_IN_URL", "/"), quote=True)),
                        status, headers)


class PasswordAccess:
    def __init__(self, application, config, reserve=reserve_attempt):
        self.application = application
        self.salt = bytes.fromhex(config["salt"])
        self.verifier = bytes.fromhex(config["verifier"])
        self.signing_key = bytes.fromhex(config["signing_key"])
        self.reserve = reserve

    def signature(self, payload):
        return hmac.new(self.signing_key, payload.encode(), hashlib.sha256).hexdigest()

    def valid_session(self, token):
        try:
            expiry, nonce, signature = token.split(".")
            return int(expiry) > time.time() and hmac.compare_digest(
                self.signature(expiry + "." + nonce).encode(), signature.encode("ascii"))
        except (ValueError, UnicodeError):
            return False

    def check_password(self, header):
        scheme, _, value = header.partition(" ")
        if scheme.lower() != "basic" or len(value) > 4096:
            return False
        try:
            username, separator, password = base64.b64decode(value, validate=True).partition(b":")
        except (ValueError, binascii.Error):
            return False
        if not separator:
            return False
        return self.verify(username, password)

    def verify(self, username, password):
        if username != b"assessment":
            return False
        if not self.reserve():
            return None
        digest = hashlib.scrypt(password, salt=self.salt, n=2**15, r=8, p=1, maxmem=64*1024*1024)
        return hmac.compare_digest(digest, self.verifier)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            return await self.application(scope, receive, send)
        if scope["type"] == "websocket":
            return await send({"type": "websocket.close", "code": 1008})
        request = Request(scope, receive)
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            origin = request.headers.get("origin")
            if origin != "https://" + request.headers.get("host", ""):
                return await PlainTextResponse("Same-origin request required", 403)(scope, receive, send)
        cookie_header = None
        form_post = request.method == "POST" and request.url.path == "/sign-in"
        destination = local_destination(request.url.path + ("?" + request.url.query if request.url.query else ""))
        authenticated = self.valid_session(request.cookies.get(COOKIE, ""))
        if form_post:
            if request.headers.get("content-type", "").split(";")[0] != "application/x-www-form-urlencoded":
                return await PlainTextResponse("Unsupported form", 415)(scope, receive, send)
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > 4096:
                    return await PlainTextResponse("Form too large", 413)(scope, receive, send)
                body.extend(chunk)
            fields = parse_qs(body.decode("utf-8", "replace"))
            destination = local_destination(fields.get("next", ["/"])[0])
            ok = await run_in_threadpool(self.verify, fields.get("username", [""])[0].encode(),
                                         fields.get("password", [""])[0].encode())
        elif not authenticated:
            if request.method == "GET" and "text/html" in request.headers.get("accept", "") and not request.headers.get("authorization"):
                return await sign_in_form("/" if request.url.path == "/sign-in" else destination)(scope, receive, send)
            ok = await run_in_threadpool(self.check_password, request.headers.get("authorization", ""))

        if form_post or not authenticated:
            if form_post and not ok:
                message = "Too many attempts. Try again in 15 minutes." if ok is None else "The username or password is incorrect."
                return await sign_in_form(destination, message, 429 if ok is None else 401)(scope, receive, send)
            if ok is None:
                return await PlainTextResponse("Try again in 15 minutes", 429, headers={
                    "Retry-After": str(WINDOW_SECONDS), "Cache-Control": "no-store"})(scope, receive, send)
            if not ok:
                return await PlainTextResponse("Sign in to Property Inspection", 401, headers={
                    "WWW-Authenticate": 'Basic realm="Property Inspection", charset="UTF-8"',
                    "Cache-Control": "no-store"})(scope, receive, send)
            payload = f"{int(time.time()) + SESSION_SECONDS}.{secrets.token_hex(16)}"
            response = RedirectResponse(destination, status_code=303, headers={"Cache-Control": "no-store"}) if form_post else Response()
            response.set_cookie(COOKIE, payload + "." + self.signature(payload), max_age=SESSION_SECONDS,
                                path="/", secure=True, httponly=True, samesite="strict")
            if form_post:
                return await response(scope, receive, send)
            cookie_header = (b"set-cookie", response.headers["set-cookie"].encode("latin-1"))

        async def private_response(message):
            if message["type"] == "http.response.start":
                headers = [(k, v) for k, v in message["headers"] if k.lower() != b"cache-control"]
                headers.append((b"cache-control", b"private, no-store"))
                if cookie_header:
                    headers.append(cookie_header)
                message = dict(message, headers=headers)
            await send(message)

        headers = [(k, v) for k, v in scope["headers"] if k.lower() not in {b"authorization", b"cookie"}]
        await self.application(dict(scope, headers=headers), receive, private_response)


def create_app():
    from web import app
    return PasswordAccess(app, json.loads(os.environ["XCORE_LOGIN_SECRET"]))
