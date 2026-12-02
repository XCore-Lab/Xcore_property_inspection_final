"""Exercise the Linux deployment adapter against the app's API without cloud credentials."""
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi.testclient import TestClient
from google.api_core.exceptions import NotFound, PreconditionFailed

import shared_store
import tickets
import web
import worker


class MemoryBucket:
    def __init__(self):
        self.objects = {}
        from threading import Lock
        self.lock = Lock()

    def blob(self, key):
        return MemoryBlob(self, key)

    def list_blobs(self, prefix):
        return [self.blob(k) for k in list(self.objects) if k.startswith(prefix)]


class MemoryBlob:
    def __init__(self, bucket, name):
        self.bucket, self.name, self.generation = bucket, name, None

    def reload(self):
        if self.name not in self.bucket.objects:
            raise NotFound("missing")
        self.generation = self.bucket.objects[self.name][0]

    def download_as_bytes(self, if_generation_match=None):
        if self.name not in self.bucket.objects:
            raise NotFound("missing")
        gen, content = self.bucket.objects[self.name]
        if if_generation_match is not None and gen != if_generation_match:
            raise PreconditionFailed("version changed")
        return content

    def upload_from_string(self, content, if_generation_match, **kwargs):
        with self.bucket.lock:
            generation = self.bucket.objects.get(self.name, (0, b""))[0]
            if generation != if_generation_match:
                raise PreconditionFailed("version changed")
            self.generation = generation + 1
            self.bucket.objects[self.name] = self.generation, content.encode() if isinstance(content, str) else content


def test_walkthrough_survives_web_restart_and_duplicate_dispatch(tmp_path, monkeypatch):
    bucket = MemoryBucket()
    transport = object.__new__(tickets.Tickets)
    transport.bucket = bucket
    transport.job = "projects/test/locations/test/jobs/gpu"
    transport.http = Mock()
    transport.http.post.return_value.status_code = 200
    transport.http.post.return_value.json.return_value = {"name": "operations/one"}
    monkeypatch.setattr(web, "Tickets", lambda: transport)
    monkeypatch.setattr(web, "configure", lambda: None)
    monkeypatch.setattr(web.walkthroughs, "UPLOADS", tmp_path)
    monkeypatch.setattr(web.walkthroughs, "WALK", tmp_path / "results")
    monkeypatch.setattr(worker.storage, "Client", lambda: SimpleNamespace(bucket=lambda _: bucket))
    monkeypatch.setenv("XCORE_TICKET_BUCKET", "test")
    monkeypatch.setenv("CLOUD_RUN_EXECUTION", "test-execution")
    inspect = Mock()
    monkeypatch.setattr(worker, "inspect", inspect)
    with TestClient(web.app) as client:
        transport.http.post.assert_not_called()
        response = client.post("/api/v1/walkthrough", data={"mode": "lite", "property_id": "house"},
                               files={"video": ("house.mp4", b"video", "video/mp4")})
        assert response.status_code == 200, response.text
        assert (tmp_path / "house_lite.mp4").read_bytes() == b"video"
        assert client.post("/api/v1/walkthrough", data={"mode": "lite"},
                           files={"video": ("house.mp4", b"second")}).status_code == 409
        assert client.delete("/api/v1/walkthrough/house_lite").status_code == 409
        args = transport.http.post.call_args.kwargs["json"]["overrides"]["containerOverrides"][0]["args"]
    with TestClient(web.app) as client:
        assert client.get("/api/v1/walkthrough/house_lite/log").json()["status"] == "queued"
        worker.run(*args)
        worker.run(*args)
        assert inspect.call_count == 1
        assert inspect.call_args.args[0]["property_id"] == "house"
        assert client.get("/api/v1/walkthrough/house_lite/log").json()["status"] == "done"
    assert transport.http.post.call_count == 1


def test_index_updates_survive_concurrent_workers():
    bucket = MemoryBucket()
    def add(_):
        def increment(old):
            value = int(old or 0) + 1
            return str(value), value
        return shared_store.revise(bucket, "counter", increment)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sorted(pool.map(add, range(30))) == list(range(1, 31))


def test_photo_dispatch_failure_visible_in_core_record(tmp_path, monkeypatch):
    from io import BytesIO

    from PIL import Image
    from backend.config.settings import get_settings
    bucket = MemoryBucket()
    transport = object.__new__(tickets.Tickets)
    transport.bucket = bucket
    transport.job = "projects/test/locations/test/jobs/gpu"
    transport.http = Mock()
    transport.http.post.return_value.status_code = 403
    transport.http.post.return_value.ok = False
    monkeypatch.setattr(web, "Tickets", lambda: transport)
    monkeypatch.setattr(web, "configure", lambda: None)
    monkeypatch.setattr(get_settings(), "data_dir", str(tmp_path))
    image = BytesIO()
    Image.new("RGB", (250, 250)).save(image, format="JPEG")
    with TestClient(web.app) as client:
        res = client.post("/api/v1/inspect", files={"image": ("apartment.jpg", image.getvalue(), "image/jpeg")},
                          data={"property_id": "apartment"})
        assert res.status_code == 200, res.text
        key = res.json()["inspection_id"]
        record = client.get(f"/api/v1/inspection/{key}").json()
        assert record["status"] == "failed" and "403" in record["error"]
        assert record["property_id"] == "apartment"
        assert client.post("/api/v1/settings/gemini", json={"model": "gemini-test"}).status_code == 403


def test_late_execution_cannot_take_newer_attempt(monkeypatch):
    bucket = MemoryBucket()
    transport = object.__new__(tickets.Tickets)
    transport.bucket = bucket
    blob, first = transport.reserve("walkthrough", "room", {"name": "room"})
    transport.update(blob, first, "failed")
    blob, second = transport.reserve("walkthrough", "room", {"name": "room"})
    transport.update(blob, second, "queued")
    monkeypatch.setenv("XCORE_TICKET_BUCKET", "test")
    monkeypatch.setattr(worker.storage, "Client", lambda: SimpleNamespace(bucket=lambda _: bucket))
    inspect = Mock()
    monkeypatch.setattr(worker, "inspect", inspect)
    worker.run(blob.name.split("/")[1][:-5], first["attempt"])
    inspect.assert_not_called()
    assert transport.read(blob)[0]["status"] == "queued"
