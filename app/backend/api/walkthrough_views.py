"""Shared presentation for saved walkthroughs. Source reports and evidence stay on disk."""
import json
import re
from html import escape
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, HTMLResponse


def walkthrough_views(root: Path, frontend: Path):
    router = APIRouter(include_in_schema=False)

    def directory(name):
        if not re.fullmatch(r"[\w-]+", name) or not (root / name).is_dir():
            raise HTTPException(404)
        return root / name

    @router.get("/walkthroughs/{name}/")
    @router.get("/walkthroughs/{name}/index.html")
    def viewer(name: str):
        folder = directory(name)
        # Coverage-only runs have a dedicated viewer and a different data schema.
        data = folder / "walkthrough.json"
        page = folder / "index.html"
        if data.is_file() and json.loads(data.read_bytes()).get("mode") != "check":
            page = frontend / "walkthrough.html"
        if not page.is_file():
            raise HTTPException(404)
        return FileResponse(page)

    @router.get("/walkthroughs/{name}/report.html", response_class=HTMLResponse)
    def report(name: str):
        folder = directory(name)
        path = folder / "report.html"
        if not path.is_file():
            raise HTTPException(404)
        page = path.read_text(encoding="utf-8")
        if '<button class="print-action"' not in page:
            style = (frontend.parent / "backend/templates/report-style.css.j2").read_text()
            page = page.replace("</style>", style + "</style>", 1)
            page = page.replace('<header class="doc">', '<header class="doc"><button class="print-action" onclick="window.print()">Print or save PDF</button>', 1)
            page = re.sub(r'\n  Models: [^<]*\(verification\)\.', '', page)
            page = re.sub(r'<div class="by">Written by [^<]*</div>', '', page)
            page = page.replace("Gemini property analysis", "Property assessment").replace("Gemini analysis", "Inspection summary").replace("Gemini underwriter summary", "Underwriter summary")
        data = folder / "walkthrough.json"
        if data.is_file():
            walk = json.loads(data.read_bytes())
            grade = walk.get("defect_grade")
            summary = ""
            if grade:
                summary = f'<p class="report-grade">Defect grade {escape(grade["grade"])} · {escape(grade["label"])}</p>'
            figures = []
            for finding in walk.get("findings", []):
                if finding.get("crop"):
                    caption = f'{finding["component"]} · {finding["defect"]} · {finding["time_s"]} s'
                    figures.append(f'<figure><img src="{escape(finding["crop"], quote=True)}" alt=""><figcaption>{escape(caption)}</figcaption></figure>')
            page = page.replace("</header>", "</header>" + summary + '<div class="report-evidence">' + "".join(figures) + "</div>", 1)
        return HTMLResponse(page)
    return router
