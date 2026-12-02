"""Coordinate the two shared XCORE indexes across web instances and GPU processes."""
import os
import tempfile
from dataclasses import replace
from pathlib import Path

from google.api_core.exceptions import NotFound, PreconditionFailed
from google.cloud import storage

from backend.services import integrity_service
from backend.services.storage import ID_RE, Store


def revise(bucket, key, transform):
    for _ in range(40):
        read = bucket.blob(key)
        try:
            read.reload()
            generation = int(read.generation)
            previous = read.download_as_bytes(if_generation_match=generation)
        except NotFound:
            previous, generation = None, 0
        except PreconditionFailed:
            continue
        content, result = transform(previous)
        try:
            bucket.blob(key).upload_from_string(content, if_generation_match=generation)
            return result
        except PreconditionFailed:
            continue
    raise RuntimeError(f"Concurrent updates to {key} exceeded retry limit")


def configure():
    bucket = storage.Client().bucket(os.environ["XCORE_DATA_BUCKET"])
    # The data bucket is mounted at PI_DATA_DIR. Use GCS generations for writes
    # which the desktop app protects with a process-local lock.
    def allocate(store):
        def increment(previous):
            if previous is None:
                last = max((int(p.name[4:]) for p in store.root.glob("INS-*") if ID_RE.fullmatch(p.name)), default=0)
            else:
                last = int(previous)
            return str(last + 1), f"INS-{last + 1:04d}"

        inspection_id = revise(bucket, "outputs/.counter", increment)
        store.dir(inspection_id).mkdir(parents=True, exist_ok=True)
        return inspection_id

    def check(image_bytes, img, ins, settings):
        def update(previous):
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "photo_index.json"
                if previous is not None:
                    path.write_bytes(previous)
                result = original_check(image_bytes, img, ins, replace(settings, data_dir=directory))
                return path.read_bytes(), result

        return revise(bucket, "photo_index.json", update)

    Store.new_id = allocate
    integrity_service.check = check


original_check = integrity_service.check
