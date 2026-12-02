"""Prepare the Docker build context for the Cloud Run images from an allowlist of repository files."""
import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BASE_MODEL = "detector/hf_cache/hub/models--google--paligemma2-3b-pt-448"
DEPTH_MODEL = "app/weights/huggingface/hub/models--depth-anything--DA3-BASE"
PATTERNS = (
    "detector/requirements.txt", "detector/*.py", "detector/models/paligemma2_grades/*",
    f"{BASE_MODEL}/refs/main", f"{BASE_MODEL}/snapshots/*/*",
    "app/requirements.txt", "app/splat/requirements.txt",
    "app/VERSION", "app/backend/**/*.py", "app/backend/config/*.yaml", "app/backend/templates/*.j2",
    "app/engine3d/**/*.py", "app/depth_anything_3/**/*.py", "app/depth_anything_3/**/*.yaml", "app/scripts/*.py",
    "app/splat/*.py", "app/splat/viewer.html",
    "app/frontend/*.html", "app/frontend/*.js", "app/frontend/*.css", "app/frontend/inspection-cover.webp",
    "app/models/gemma4/*.gguf",
    f"{DEPTH_MODEL}/refs/main", f"{DEPTH_MODEL}/snapshots/*/*",
)
WEIGHTS = {".gguf", ".safetensors"}
WRAPPER = ("Dockerfile", "llama-server.sh", "worker.py", "web.py", "tickets.py", "shared_store.py",
           "standalone.py", "login.html")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="New directory for the Docker build context")
    parser.add_argument("--cloud-cache", action="store_true",
                        help="List the model weights for Cloud Build to fetch from the build bucket; do not copy them")
    args = parser.parse_args()
    dest = args.output.resolve()
    if dest.exists():
        parser.error("Output must be a new directory")
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        context = Path(tmp) / "context"
        remote = []
        for pattern in PATTERNS:
            paths = sorted(ROOT.glob(pattern))
            if not paths:
                raise ValueError(f"Missing input: {pattern}")
            for source in paths:
                relative = source.relative_to(ROOT).as_posix()
                if source.is_symlink() or not source.is_file():
                    raise ValueError(f"Unexpected input: {relative}")
                if args.cloud_cache and source.suffix in WEIGHTS:
                    # The digest is the object name in the build bucket, and Cloud Build checks it after the fetch.
                    with source.open("rb") as stream:
                        digest = hashlib.file_digest(stream, "sha256").hexdigest()
                    remote.append(f"{digest} {digest}/{source.name} {relative}")
                    continue
                target = context / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                if sys.platform == "darwin":
                    subprocess.run(["cp", "-c", str(source), str(target)], check=True)
                else:
                    shutil.copyfile(source, target)
        if remote:
            (context / "remote-weights.txt").write_text("\n".join(remote) + "\n")
        for name in WRAPPER:
            shutil.copyfile(HERE / name, context / name)
        os.rename(context, dest)


if __name__ == "__main__":
    main()
