import hashlib

from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from standalone import COOKIE, PasswordAccess


def test_standalone_protects_all_paths_and_checks_origin():
    async def endpoint(request):
        return JSONResponse({"authorized": "authorization" in request.headers})

    salt = bytes(range(16))
    password = "test-fixture-only"
    verifier = hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=64*1024*1024)
    allowed = iter([False, True, True])
    app = PasswordAccess(Starlette(routes=[Route("/{path:path}", endpoint, methods=["GET", "POST"])]),
                         {"salt": salt.hex(), "verifier": verifier.hex(), "signing_key": "01"*32},
                         reserve=lambda: next(allowed))
    client = TestClient(app, base_url="https://example.test")
    for path in ("/", "/api/v1/health", "/walkthroughs/test/report.html"):
        assert client.get(path).status_code == 401
    assert client.get("/", auth=("assessment", password)).status_code == 429
    assert client.get("/", auth=("assessment", "wrong")).status_code == 401
    login = client.get("/", auth=("assessment", password))
    assert login.status_code == 200 and login.json() == {"authorized": False}
    assert "Secure" in login.headers["set-cookie"] and "HttpOnly" in login.headers["set-cookie"]
    assert client.get("/api/v1/health").status_code == 200
    assert client.post("/api/v1/inspect", headers={"Origin": "https://elsewhere.test"}).status_code == 403
    assert client.post("/api/v1/inspect", headers={"Origin": "https://example.test"}).status_code == 200
    client.cookies.clear()
    client.cookies.set(COOKIE, "9999999999.invalid.signature")
    assert client.get("/api/v1/health").status_code == 401


def test_browser_sign_in_returns_to_saved_report_and_respects_rate_limit():
    async def endpoint(request):
        return JSONResponse({"signed_in": True})

    password = "browser-fixture"
    salt = bytes(range(16))
    verifier = hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=64*1024*1024)
    attempts = iter([True, False, True, True])
    app = PasswordAccess(Starlette(routes=[Route("/{path:path}", endpoint)]),
                         {"salt": salt.hex(), "verifier": verifier.hex(), "signing_key": "02"*32},
                         reserve=lambda: next(attempts))
    client = TestClient(app, base_url="https://example.test")
    path = "/walkthroughs/grade_B/report.html"
    assert path in client.get(path, headers={"Accept": "text/html"}).text
    fields = {"username": "assessment", "password": "wrong", "next": path}
    headers = {"Origin": "https://example.test"}
    assert client.post("/sign-in", data=fields).status_code == 403
    assert client.post("/sign-in", data=fields, headers=headers).status_code == 401
    limited = client.post("/sign-in", data=fields, headers=headers)
    assert limited.status_code == 429 and limited.headers["Retry-After"] == "900"
    fields["password"] = password
    login = client.post("/sign-in", data=fields, headers=headers, follow_redirects=False)
    assert login.status_code == 303 and login.headers["location"] == path
    assert COOKIE in client.cookies and client.get(path).json()["signed_in"]
    fields["next"] = "//elsewhere.test"
    assert client.post("/sign-in", data=fields, headers=headers, follow_redirects=False).headers["location"] == "/"
