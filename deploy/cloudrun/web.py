"""Cloud Run entry point. Serve the app's UI and offload inference to GPU jobs."""
import json
import re
import shutil
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse
from google.api_core.exceptions import NotFound

from backend.api import walkthroughs
from backend.main import app
from backend.services.pipeline import InspectionPipeline
from backend.services.storage import Store
from backend.services.locate_service import Localizer
from backend.services import walk_progress
from shared_store import configure
from tickets import Busy, Tickets


class JobLocalizer(Localizer):
    # The CPU process creates records and serves reports. Only a GPU job calls locate().
    name = "paligemma"
    model_name = "PaliGemma 2"

    def info(self):
        return {"backend": self.name, "model": self.model_name, "runtime": "Cloud Run GPU job"}


class WebPhotoStore(Store):
    def __init__(self, root, tickets):
        super().__init__(root)
        self.tickets = tickets

    def new_id(self):
        key = super().new_id()
        self.tickets.reserve("photo", key, {"inspection_id": key})
        return key

    def reconcile(self, inspection):
        if inspection.status not in {"running", "queued"}:
            return inspection
        key = inspection.inspection_id
        blob = self.tickets.blob("photo", key)
        record, generation = self.tickets.status(blob)
        if record.get("status") == "uploading":
            # inspection.json is written only after the source image is completely persisted.
            self.tickets.ready(blob, record, generation)
        elif record.get("status") == "failed":
            inspection.status = "failed"
            inspection.error = record.get("error", "GPU job failed")
            self.save(inspection)
        return inspection

    def load(self, key):
        return self.reconcile(super().load(key))

    def list(self, property_id=None):
        return [self.reconcile(item) for item in super().list(property_id)]


class PhotoJobs:
    def __init__(self, tickets):
        self.tickets = tickets

    def submit(self, inspection_id):
        blob = self.tickets.blob("photo", inspection_id)
        record, generation = self.tickets.read(blob)
        if record.get("status") == "uploading":
            self.tickets.ready(blob, record, generation)

    @property
    def current(self):
        return [r["key"] for r in self.tickets.all() if r["kind"] == "photo" and r["status"] == "running"]

    @property
    def q(self):
        return self

    @property
    def queue(self):
        return [r["key"] for r in self.tickets.all() if r["kind"] == "photo" and r["status"] in {"queued", "uploading"}]

    def qsize(self):
        return len(self.queue)


@asynccontextmanager
async def lifespan(application):
    configure()
    application.state.tickets = Tickets()
    application.state.pipeline = InspectionPipeline(localizer=JobLocalizer())
    application.state.pipeline.store = WebPhotoStore(application.state.pipeline.store.root, application.state.tickets)
    application.state.runner = PhotoJobs(application.state.tickets)
    yield


app.router.lifespan_context = lifespan
router = APIRouter(prefix="/api/v1")


@app.middleware("http")
async def remote_settings(request: Request, call_next):
    # A container proxy can appear as localhost to the desktop settings handler.
    if request.method == "POST" and request.url.path.rstrip("/").startswith("/api/v1/settings/"):
        return JSONResponse({"detail": "Gemini is configured by the deployment administrator."}, status_code=403)
    return await call_next(request)



@router.post("/walkthrough")
def submit_walkthrough(request: Request, video: UploadFile = File(...), property_id: str = Form(""),
                       slam_args: str = Form(""), mode: str = Form("advanced"), phone_poses: UploadFile | None = File(None)):
    tickets = request.app.state.tickets
    filename = Path(video.filename or "walkthrough.mp4")
    name = re.sub(r"[^A-Za-z0-9_-]+", "_", filename.stem)[:55] or "walkthrough"
    mode = mode.strip().lower()
    if mode in {"check", "lite"}:
        name += "_" + mode
    else:
        mode = "advanced"
    poses = None
    if phone_poses and phone_poses.filename:
        poses = phone_poses.file.read()
        try:
            if len(json.loads(poses)["frames"]) < 2:
                raise ValueError
        except (TypeError, KeyError, ValueError) as exc:
            raise HTTPException(400, "phone_poses needs a JSON object with at least two frames") from exc
    path = walkthroughs.UPLOADS / (name + (filename.suffix or ".mp4"))
    try:
        blob, record = tickets.reserve("walkthrough", name, dict(name=name, mode=mode, video=path.name,
                                      property_id=property_id, slam_args=slam_args, phone_poses=poses is not None))
    except Busy as exc:
        raise HTTPException(409, str(exc)) from exc
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("wb") as target:
            shutil.copyfileobj(video.file, target, length=1024 * 1024)
        if poses is not None:
            (path.parent / f"{name}_phone_poses.json").write_bytes(poses)
        (path.parent / f"{name}.log").write_text("[queued] starting the GPU job\n", encoding="utf-8")
    except Exception:
        tickets.update(blob, record, "failed")
        raise
    tickets.dispatch(blob, record)
    return {"name": name, "mode": mode, "status": "running", "log": f"/api/v1/walkthrough/{name}/log",
            "view": f"/walkthroughs/{name}/"}


@router.get("/walkthroughs")
def list_walkthroughs(request: Request):
    rows = walkthroughs.list_walkthroughs()
    for record in request.app.state.tickets.all():
        if record["kind"] == "walkthrough" and record["status"] != "done":
            name = record["name"]
            rows = [r for r in rows if r["name"] != name]
            rows.append({"name": name, "status": record["status"], "log": f"/api/v1/walkthrough/{name}/log"})
    return rows


@router.get("/walkthrough/{name}/log")
def log(request: Request, name: str):
    tickets = request.app.state.tickets
    report = walkthroughs.walkthrough_log(name)
    record, _ = tickets.status(tickets.blob("walkthrough", name))
    if record:
        report["status"] = record["status"]
        try:
            content = tickets.bucket.blob(f"progress/{record['attempt']}.json").download_as_bytes()
        except NotFound:
            return report
        progress = json.loads(content)
        report["progress"] = walk_progress.estimate(progress["seen"], progress["counts"], progress["started"])
    return report


@router.delete("/walkthrough/{name}")
def delete_walkthrough(request: Request, name: str):
    tickets = request.app.state.tickets
    blob = tickets.blob("walkthrough", name)
    record, generation = tickets.status(blob)
    if record.get("status") in {"queued", "uploading", "running", "deleting"}:
        raise HTTPException(409, "This walkthrough is still being processed")
    deleting = dict(record, kind="walkthrough", key=name, name=name, status="deleting", deletion_started=time.time())
    if not tickets.replace_if_current(blob, deleting, generation):
        raise HTTPException(409, "Walkthrough request changed during deletion")
    generation = int(blob.generation)
    try:
        result = walkthroughs.delete_walkthrough(request, name)
    except Exception:
        if record:
            tickets.replace_if_current(blob, record, generation)
        else:
            blob.delete(if_generation_match=generation)
        raise
    if record.get("attempt"):
        try:
            tickets.bucket.blob(f"progress/{record['attempt']}.json").delete()
        except NotFound:
            pass
    blob.delete(if_generation_match=generation)
    return result


# Install only these cloud transports ahead of their corresponding local routes.
# Every other route and the static UI use the app's normal handlers.
original_routes = list(app.router.routes)
app.include_router(router)
app.router.routes[:] = app.router.routes[len(original_routes):] + original_routes
