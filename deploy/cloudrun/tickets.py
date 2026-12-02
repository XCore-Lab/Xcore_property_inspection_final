"""Persist a request before dispatching it to a Cloud Run job execution."""
import json
import os
import time
from uuid import NAMESPACE_URL, uuid4, uuid5

from requests import RequestException

import google.auth
from google.api_core.exceptions import NotFound, PreconditionFailed
from google.auth.transport.requests import AuthorizedSession
from google.cloud import storage


class Busy(Exception):
    pass


class Tickets:
    def __init__(self):
        self.bucket = storage.Client().bucket(os.environ["XCORE_TICKET_BUCKET"])
        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        self.http = AuthorizedSession(credentials)
        self.job = os.environ["XCORE_GPU_JOB"]

    def blob(self, kind, key):
        ticket = uuid5(NAMESPACE_URL, f"xcore/{kind}/{key}")
        return self.bucket.blob(f"requests/{ticket}.json")

    def read(self, blob):
        try:
            # load the exact generation, retry if a worker completed during the read
            for _ in range(5):
                current = self.bucket.blob(blob.name)
                current.reload()
                generation = int(current.generation)
                try:
                    return json.loads(current.download_as_bytes(if_generation_match=generation)), generation
                except (NotFound, PreconditionFailed):
                    continue
            raise Busy("Request state changed while reading")
        except NotFound:
            return {}, 0

    def reserve(self, kind, key, fields):
        blob = self.blob(kind, key)
        previous, generation = self.status(blob)
        if previous.get("status") in {"uploading", "queued", "running", "deleting"}:
            raise Busy(f"{key} is already being processed")
        record = dict(fields, kind=kind, key=key, attempt=uuid4().hex, status="uploading", created=time.time())
        try:
            blob.upload_from_string(json.dumps(record), content_type="application/json", if_generation_match=generation)
        except PreconditionFailed as exc:
            raise Busy(f"{key} is already being processed") from exc
        return blob, record

    def update(self, blob, record, status):
        generation = int(blob.generation)
        record = dict(record, status=status)
        blob.upload_from_string(json.dumps(record), content_type="application/json", if_generation_match=generation)
        return record

    def dispatch(self, blob, record):
        self.ready(blob, record, int(blob.generation))

    def ready(self, blob, record, generation):
        queued = dict(record, status="queued", dispatch_time=time.time())
        if self.replace_if_current(blob, queued, generation):
            self.launch(blob, queued, int(blob.generation))

    def launch(self, blob, record, generation):
        ticket_id = blob.name.rsplit("/", 1)[-1].removesuffix(".json")
        try:
            response = self.http.post(f"https://run.googleapis.com/v2/{self.job}:run", json={
                "overrides": {"containerOverrides": [{"args": [ticket_id, record["attempt"]]}]}}, timeout=20)
        except RequestException:
            # RunJob may have accepted the request. A later poll can resubmit the same attempt safely.
            return
        if response.status_code >= 500 or response.status_code in {408, 429}:
            return
        if response.ok:
            record = dict(record, operation=response.json()["name"])
        else:
            record = dict(record, status="failed", error=f"Cloud Run returned HTTP {response.status_code}")
        self.replace_if_current(blob, record, generation)

    def replace_if_current(self, blob, record, generation):
        try:
            blob.upload_from_string(json.dumps(record), content_type="application/json",
                                    if_generation_match=generation)
            return True
        except PreconditionFailed:
            return False

    def status(self, blob):
        record, generation = self.read(blob)
        state = record.get("status")
        if state == "deleting" and time.time() - record["deletion_started"] > 5400:
            self.replace_if_current(blob, dict(record, status="failed", error="Deletion interrupted"), generation)
            return self.read(blob)
        if state not in {"uploading", "queued", "running"}:
            return record, generation
        now = time.time()
        if state == "uploading" and now - record["created"] > 5400:
            self.replace_if_current(blob, dict(record, status="failed", error="Upload interrupted"), generation)
        elif state != "uploading" and now - record.get("dispatch_time", record["created"]) > 60:
            checked = dict(record, dispatch_time=now)
            if state == "queued" and not record.get("operation"):
                if self.replace_if_current(blob, checked, generation):
                    self.launch(blob, checked, int(blob.generation))
            else:
                self.check_execution(blob, record, generation)
        return self.read(blob)

    def check_execution(self, blob, record, generation):
        resource = record.get("operation")
        if record.get("execution"):
            resource = f"{self.job}/executions/{record['execution']}"
        if not resource:
            return
        response = self.http.get(f"https://run.googleapis.com/v2/{resource}", timeout=10)
        if response.ok:
            result = response.json()
            if result.get("done") or result.get("completionTime"):
                self.replace_if_current(blob, dict(record, status="failed",
                                        error="Execution ended before publishing its result"), generation)
        elif response.status_code == 404:
            self.replace_if_current(blob, dict(record, status="failed", error="Execution no longer exists"), generation)

    def all(self):
        for blob in self.bucket.list_blobs(prefix="requests/"):
            record, _ = self.status(blob)
            if record:
                yield record
