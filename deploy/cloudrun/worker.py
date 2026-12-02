"""Run one durable inspection request using the app's pipeline."""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from uuid import UUID

from google.api_core.exceptions import PreconditionFailed
from google.cloud import storage


def inspect(record):
    from backend.config.settings import ROOT, get_settings
    from backend.services.pipeline import InspectionPipeline

    if record["kind"] == "photo":
        from shared_store import configure
        configure()
        pipeline = InspectionPipeline()
        result = pipeline.run(record["inspection_id"])
        if result.status != "done":
            raise RuntimeError(f"Photo inspection {result.inspection_id} failed")
        return

    if record["kind"] != "walkthrough" or record["mode"] not in {"advanced", "lite", "check"}:
        raise ValueError("Invalid walkthrough request")
    name = record["name"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,65}", name):
        raise ValueError("Invalid walkthrough name")
    uploads = Path(get_settings().data_dir) / "uploads"
    video = Path(record["video"])
    if video.name != str(video) or video.stem != name:
        raise ValueError("Invalid video path")
    command = [sys.executable, str(Path(__file__).resolve()), "--walkthrough", "--run-slam",
               "--name", name, "--video", str(uploads / video), "--mode", record["mode"]]
    if record.get("property_id"):
        command.extend(["--property", record["property_id"]])
    if record.get("phone_poses"):
        command.extend(["--phone-poses", str(uploads / f"{name}_phone_poses.json")])
    if record.get("slam_args"):
        command.extend(["--slam-args", record["slam_args"]])
    # GCS mounts publish an open file on close. Snapshot the native progress log
    # while the subprocess is running so a different instance can display it.
    from backend.services import walk_progress
    client = storage.Client()
    log_blob = client.bucket(os.environ["XCORE_DATA_BUCKET"]).blob(f"uploads/{name}.log")
    progress = client.bucket(os.environ["XCORE_TICKET_BUCKET"]).blob(f"progress/{record['attempt']}.json")
    started = time.time()
    seen, counts = {}, {"check": int(record["mode"] == "check")}
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "walkthrough.log"
        with path.open("wb") as log, subprocess.Popen(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT) as proc:
            last_size = -1
            while True:
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
                size = path.stat().st_size
                if size != last_size:
                    content = path.read_bytes()
                    walk_progress.scan(content.decode("utf-8", errors="replace").splitlines(), seen, counts)
                    log_blob.upload_from_string(content, content_type="text/plain")
                    progress.upload_from_string(json.dumps(dict(started=started, seen=seen, counts=counts)),
                                                content_type="application/json")
                    last_size = size
                if proc.returncode is not None:
                    if proc.returncode:
                        raise subprocess.CalledProcessError(proc.returncode, command)
                    break


def run(ticket_id, attempt):
    bucket = storage.Client().bucket(os.environ["XCORE_TICKET_BUCKET"])
    key = f"requests/{UUID(ticket_id)}.json"
    for _ in range(10):
        blob = bucket.blob(key)
        blob.reload()
        generation = int(blob.generation)
        try:
            record = json.loads(blob.download_as_bytes(if_generation_match=generation))
            if record["attempt"] != attempt or record["status"] in {"done", "running"}:
                return
            if record["status"] != "queued":
                raise RuntimeError(f"Request is {record['status']}")
            record.update(status="running", execution=os.environ["CLOUD_RUN_EXECUTION"])
            blob.upload_from_string(json.dumps(record), content_type="application/json",
                                    if_generation_match=generation)
            break
        except PreconditionFailed:
            # The dispatcher can attach the operation name while the worker is starting.
            continue
    else:
        raise RuntimeError("Could not claim request after concurrent updates")
    generation = int(blob.generation)
    try:
        inspect(record)
        record["status"] = "done"
    except Exception:
        record["status"] = "failed"
        raise
    finally:
        blob.upload_from_string(json.dumps(record), content_type="application/json",
                                if_generation_match=generation)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--walkthrough"]:
        import runpy
        from backend.config.settings import ROOT
        from shared_store import configure

        configure()
        sys.argv = [str(ROOT / "scripts" / "inspect_walkthrough.py"), *sys.argv[2:]]
        sys.path.insert(0, str(ROOT / "scripts"))
        runpy.run_path(sys.argv[0], run_name="__main__")
        sys.exit(0)
    if len(sys.argv) != 3:
        sys.exit("Usage: worker.py TICKET_UUID ATTEMPT")
    run(sys.argv[1], sys.argv[2])
