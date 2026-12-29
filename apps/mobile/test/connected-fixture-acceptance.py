#!/usr/bin/env python3
"""Test-only connected browser slice through the real API and shared mapper.

No production config, photos, camera, provider, external network, actual auth,
or OS clipboard. A disposable scratch Expo build starts on Review with two
synthetic completed local drafts, whose validated attributes came from the
actual fixture API. The browser itself performs the edit and export requests.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from functools import partial
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Thread
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener
from uuid import UUID

ROOT = Path(__file__).resolve().parents[3]
MOBILE = ROOT / "apps/mobile"
USER = UUID("11111111-1111-4111-8111-111111111111")
FOREIGN = UUID("22222222-2222-4222-8222-222222222222")
MAX_BODY = 65_536


class FixtureFiles(SimpleHTTPRequestHandler):
    """Static files plus allowlisted TestClient routes; loopback only."""

    def log_message(self, *_):
        pass

    def json_response(self, status, value):
        self.send_bytes(status, "application/json", json.dumps(value).encode())

    def send_bytes(self, status, content_type, data):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/__fixture/verification":
            with self.server.lock:
                self.json_response(200, self.server.verification())
        elif path == "/__fixture/generated.jpg":
            self.send_bytes(200, "image/jpeg", self.server.generated)
        elif path.startswith("/v1/"):
            self.handle_api()
        else:
            super().do_GET()

    def do_PATCH(self):
        self.handle_api()

    def do_POST(self):
        self.handle_api()

    def do_PUT(self):
        self.handle_api()

    def handle_api(self):
        path = urlsplit(self.path).path
        query = urlsplit(self.path).query
        exact_upload = (
            self.command == "PUT"
            and self.path == self.server.upload_path
            and self.server.upload_path is not None
        )
        if not exact_upload and ((self.command, path) not in self.server.allowed or query):
            self.server.blocked.append((self.command, path))
            self.json_response(403, {"error": "Fixture bridge route not allowed"})
            return
        if (
            not exact_upload and self.headers.get("x-snaplist-user-id") != str(USER)
        ) or self.headers.get("Authorization"):
            self.server.blocked.append((self.command, path))
            self.json_response(403, {"error": "Only synthetic local fixture identity is allowed"})
            return
        size = int(self.headers.get("Content-Length", "0"))
        if size < 0 or size > MAX_BODY:
            self.json_response(413, {"error": "Fixture body too large"})
            return
        body = self.rfile.read(size)
        headers = {
            key: self.headers[key]
            for key in ("x-snaplist-user-id", "content-type", "accept", "x-snaplist-fields-touched")
            if key in self.headers
        }
        with self.server.lock:
            # A single generated image, no arbitrary upload/target, no arbitrary job start.
            if exact_upload:
                if body != self.server.generated or self.server.uploaded:
                    self.server.blocked.append((self.command, path))
                    self.json_response(403, {"error": "Only one exact generated JPEG is allowed"})
                    return
                if not self.server.queued_seen:
                    self.json_response(409, {"error": "Observe queued state before upload"})
                    return
                request = {"sha256": hashlib.sha256(body).hexdigest(), "bytes": len(body)}
            else:
                request = json.loads(body) if body else None
            if path == "/v1/items" and self.command == "POST":
                if self.server.created is not None or request != {
                    "filename": "generated-fixture.jpg"
                }:
                    self.server.blocked.append((self.command, path))
                    self.json_response(
                        403, {"error": "Only one generated fixture intake is allowed"}
                    )
                    return
            if path == "/__fixture/process":
                if (
                    not self.server.uploaded
                    or self.server.processed
                    or request
                    != {
                        "item_id": self.server.created["item_id"],
                        "job_id": self.server.created["job_id"],
                    }
                ):
                    self.json_response(409, {"error": "Exact uploaded fixture required"})
                    return
                self.server.process()
                self.server.processed = True
                self.server.calls.append(
                    {
                        "method": "POST",
                        "path": path,
                        "status": 200,
                        "request": request,
                        "response": {"processed": True},
                    }
                )
                self.json_response(200, {"processed": True})
                return
            response = self.server.client.request(
                self.command, self.path, headers=headers, content=body or None
            )
            if path == "/v1/items" and self.command == "POST" and response.status_code == 202:
                self.server.register_created(response.json())
            if exact_upload and response.status_code == 201:
                self.server.uploaded = True
            is_job = (
                self.server.created is not None
                and path == f"/v1/jobs/{self.server.created['job_id']}"
            )
            if is_job and response.status_code == 200 and response.json()["state"] == "queued":
                self.server.queued_seen = True
            self.server.calls.append(
                {
                    "method": self.command,
                    "path": path,
                    "status": response.status_code,
                    "request": request,
                    "response": response.json()
                    if path in ("/v1/exports", "/v1/items") or is_job
                    else None,
                }
            )
        self.send_bytes(
            response.status_code,
            response.headers.get("content-type", "application/json"),
            response.content,
        )


def backend(args):
    if (
        os.environ.get("SNAPLIST_FIXTURE_ONLY") != "1"
        or args.fixture_file is None
        or args.dist is None
        or args.fixture_file.parent.resolve() != Path.cwd().resolve()
        or os.environ.get("SNAPLIST_DB") != ":memory:"
        or os.environ.get("ENV") != "local"
        or os.environ.get("SNAPLIST_STORAGE_BACKEND") != "local"
        or Path(os.environ.get("HOME", "/")).resolve() != Path.cwd().resolve()
        or Path(os.environ.get("SNAPLIST_STORAGE_DIR", "/")).parent.resolve()
        != Path.cwd().resolve()
        or args.dist.parent.resolve() != Path.cwd().resolve()
        or (Path.cwd() / ".env").exists()
    ):
        raise SystemExit("Backend mode requires a disposable orchestrated fixture environment.")

    # The orchestration process supplies only a minimal environment and an
    # empty scratch cwd; never import the API in the user's normal environment.
    # Refuse all outbound Python socket connections (TestClient is in process).
    def deny_network(event, _arguments):
        if event in {"socket.connect", "socket.getaddrinfo", "socket.gethostbyname"}:
            raise RuntimeError("Fixture backend outbound sockets are forbidden")

    sys.addaudithook(deny_network)
    from fastapi.testclient import TestClient
    from PIL import Image, ImageDraw

    from apps.api.jobs import pipeline
    from apps.api.main import create_app
    from apps.api.repository import SqliteRepository
    from apps.api.schemas import ItemAttributes, JobState
    from apps.api.settings import Settings
    from apps.api.storage import LocalStorage
    from apps.api.tests.test_pipeline_e2e import FakeExtractor, full_frame_segment, worker_for

    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(FixtureFiles, directory=str(args.dist)))
    origin = f"http://127.0.0.1:{server.server_port}"
    repository = SqliteRepository(":memory:")
    storage = LocalStorage(
        args.fixture_file.parent / "objects",
        secret=b"disposable-fictional-local-signing-key",
        max_upload_bytes=10_000_000,  # Worker-generated PNG may exceed bridge request cap.
    )
    settings = Settings(env="local", supabase_jwt_secret="", storage_backend="local")
    assert not settings.supabase_url and not settings.stripe_secret
    assert not settings.fashn_api_key and not settings.modal_token_id

    intake = []

    def make_image(label, color):
        # A schematic generated tee, not a photograph or model benchmark.
        image = Image.new("RGB", (256, 320), "white")
        draw = ImageDraw.Draw(image)
        draw.polygon(
            [
                (44, 70),
                (94, 40),
                (162, 40),
                (212, 70),
                (236, 134),
                (189, 150),
                (180, 279),
                (76, 279),
                (67, 150),
                (20, 134),
            ],
            fill=color,
        )
        draw.rectangle((83, 90, 173, 118), fill="white")
        draw.text((87, 97), label, fill="black")
        jpeg = io.BytesIO()
        image.save(jpeg, format="JPEG", quality=90)
        return jpeg.getvalue()

    def prepared(client, owner, label, color, condition):
        generated = make_image(label, color)

        headers = {"x-snaplist-user-id": str(owner)}
        created = client.post(
            "/v1/items", headers=headers, json={"filename": "generated-fixture.jpg"}
        )
        assert created.status_code == 202, created.text
        ids = created.json()
        item_id, job_id = UUID(ids["item_id"]), UUID(ids["job_id"])
        job_path = f"/v1/jobs/{job_id}"
        queued = client.get(job_path, headers=headers)
        assert queued.status_code == 200 and queued.json()["state"] == "queued"
        assert queued.json()["item_id"] == str(item_id)
        assert repository.get_item(item_id, user_id=owner).path_for("source") is None

        signed = urlsplit(ids["upload_url"])
        upload_path = signed.path + "?" + signed.query
        uploaded = client.put(
            upload_path, content=generated, headers={"content-type": "image/jpeg"}
        )
        assert uploaded.status_code == 201, uploaded.text
        return complete(client, owner, label, color, condition, generated, ids)

    def complete(client, owner, label, color, condition, generated, ids):
        digest = hashlib.sha256(generated).hexdigest()
        headers = {"x-snaplist-user-id": str(owner)}
        item_id, job_id = UUID(ids["item_id"]), UUID(ids["job_id"])
        job_path = f"/v1/jobs/{job_id}"
        queued = client.get(job_path, headers=headers)
        assert queued.status_code == 200 and queued.json()["state"] == "queued"
        source = repository.get_item(item_id, user_id=owner)
        assert source and source.path_for("source")
        assert storage.read(source.path_for("source")) == generated

        class FixtureExtractor(FakeExtractor):
            def extract(self, photo):
                assert photo == generated
                attrs = super().extract(photo).model_dump(mode="json")
                attrs.update(
                    {
                        "subcategory": "fictional tee",
                        "colors": [color],
                        "brand": label,
                        "size_label": "M",
                        "condition": condition,
                        "confidence": {},
                        "needs_review": [],
                    }
                )
                return ItemAttributes.model_validate(attrs)

        fake = FixtureExtractor()
        original_segment = pipeline.segment
        pipeline.segment = lambda photo, *_a, **_kw: full_frame_segment(photo)
        try:
            worker = worker_for(repository, storage, extractor=fake)
            assert worker.run_pending() == 1, client.get(job_path, headers=headers).text
        finally:
            pipeline.segment = original_segment

        done = client.get(job_path, headers=headers)
        assert done.status_code == 200 and done.json()["state"] == "done", done.text
        assert done.json()["item_id"] == str(item_id)
        assert fake.calls == 1, (done.text, fake.calls)
        job = repository.get_job(job_id, user_id=owner)
        assert job is not None and job.state is JobState.DONE
        assert job.provider and "fake-vlm" in job.provider
        assert job.cost_micros is None
        pack = client.get(f"/v1/items/{item_id}", headers=headers)
        assert pack.status_code == 200
        attributes = pack.json()["attributes"]
        assert attributes["brand"] == label and attributes["model_version"] == "fake-vlm-1"
        assert attributes["confidence"] == {}
        item = repository.get_item(item_id, user_id=owner)
        assert item is not None
        assets = {asset.kind: asset for asset in item.assets}
        assert set(assets) == {"source", "cutout", "prettified"}
        for kind, asset in assets.items():
            data = storage.read(asset.storage_path)
            assert asset.meta and asset.meta["sha256"] == hashlib.sha256(data).hexdigest()
            assert f"/{owner}/{item_id}/" in "/" + asset.storage_path
            if kind == "source":
                assert data == generated and asset.meta["sha256"] == digest
                continue
            signed_read = urlsplit(pack.json()[kind + "_url"])
            fetched = client.get(signed_read.path + "?" + signed_read.query)
            assert fetched.status_code == 200 and fetched.content == data
            with Image.open(io.BytesIO(data)) as processed:
                processed.verify()
        intake.append(
            {
                "item_id": str(item_id),
                "job_id": str(job_id),
                "source_sha256": digest,
                "create": 202,
                "upload": 201,
                "states": [queued.json()["state"], done.json()["state"]],
                "assets": sorted(assets),
                "prettified_path": urlsplit(pack.json()["prettified_url"]).path,
                "provider": job.provider,
                "model_cost": job.cost_micros,
            }
        )
        return {
            "item_id": str(item_id),
            "server_item_id": str(item_id),
            "server_job_id": str(job_id),
            "idempotency_key": str(job_id),
            "capture_mode": "single",
            "status": "done",
            "upload_state": "uploaded",
            "capture_source": "mock",
            "originalColor": "#c2c2ba",
            "prettifiedColor": "#f5f5f0",
            "attributes": attributes,
            "on_model_state": "not_requested",
            "on_model_urls": [],
            "vton_status": "queued",
            "created_at": done.json()["created_at"],
            "job_latency_ms": 0,
            "prettify_latency_ms": 0,
            "attrs_latency_ms": 0,
            "retry_count": 0,
        }

    try:
        with TestClient(
            create_app(repository=repository, storage=storage, settings=settings),
            base_url=origin,
        ) as client:
            first = prepared(client, USER, "FixtureAlpha", "black", "new_with_tags")
            foreign = prepared(client, FOREIGN, "FixtureForeign", "olive", "good")
            headers = {"x-snaplist-user-id": str(USER)}
            denied = client.post(
                "/v1/exports",
                headers=headers,
                json={"marketplace": "ebay", "item_ids": [foreign["item_id"]]},
            )
            assert denied.status_code == 404
            server.client = client
            server.lock = Lock()
            server.calls = []
            server.blocked = []
            server.generated = make_image("FixtureBravo", "navy")
            server.created = None
            server.upload_path = None
            server.uploaded = server.processed = server.queued_seen = False
            server.allowed = {
                ("POST", "/v1/items"),
                ("POST", "/__fixture/process"),
                ("GET", "/v1/usage"),
                ("POST", "/v1/events"),
                ("POST", "/v1/exports"),
                ("PATCH", f"/v1/items/{first['item_id']}/attributes"),
            }

            def register_created(ids):
                server.created = ids
                upload = urlsplit(ids["upload_url"])
                assert upload.netloc == urlsplit(origin).netloc
                server.upload_path = upload.path + "?" + upload.query
                server.allowed.update(
                    {
                        ("GET", f"/v1/jobs/{ids['job_id']}"),
                        ("GET", f"/v1/items/{ids['item_id']}"),
                        ("PATCH", f"/v1/items/{ids['item_id']}/attributes"),
                    }
                )
                # Check the authentic claim predicate before browser upload.
                assert worker_for(repository, storage).run_pending() == 0

            def process():
                complete(
                    client, USER, "FixtureBravo", "navy", "good", server.generated, server.created
                )

            server.register_created = register_created
            server.process = process

            def verification():
                return {
                    "calls": server.calls,
                    "rejected_fixture_requests": server.blocked,
                    "first_condition": repository.get_item(
                        UUID(first["item_id"]), user_id=USER
                    ).attributes.condition.value,
                    "second_condition": repository.get_item(
                        UUID(server.created["item_id"]), user_id=USER
                    ).attributes.condition.value
                    if server.processed
                    else None,
                    "foreign_refused": denied.status_code,
                    "intake": intake,
                }

            server.verification = verification
            args.fixture_file.write_text(
                json.dumps(
                    {
                        "origin": origin,
                        "user_id": str(USER),
                        "drafts": [first],
                    }
                )
            )
            server.serve_forever()
    finally:
        server.server_close()
        repository.close()


class LoopbackProxy(BaseHTTPRequestHandler):
    """Never forwards outside the one fixture origin, including CONNECT."""

    def log_message(self, *_):
        pass

    def reject(self):
        self.server.denied.append((self.command, urlsplit(self.path).netloc or self.path))
        self.send_error(403, "No external networking in fixture acceptance")

    def forward_local(self):
        target = urlsplit(self.path)
        if target.scheme != "http" or target.netloc != self.server.origin.netloc:
            return self.reject()
        if self.headers.get("Authorization"):
            return self.reject()
        size = int(self.headers.get("Content-Length", "0"))
        if size < 0 or size > MAX_BODY:
            self.send_error(413)
            return
        body = self.rfile.read(size)
        connection = HTTPConnection("127.0.0.1", self.server.origin.port, timeout=10)
        try:
            path = target.path or "/"
            if target.query:
                path += "?" + target.query
            headers = {
                key: self.headers[key]
                for key in (
                    "content-type",
                    "accept",
                    "x-snaplist-user-id",
                    "x-snaplist-fields-touched",
                )
                if key in self.headers
            }
            connection.request(self.command, path, body=body or None, headers=headers)
            response = connection.getresponse()
            data = response.read()
            self.send_response(response.status)
            self.send_header("Content-Type", response.getheader("Content-Type", "text/plain"))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        finally:
            connection.close()

    do_CONNECT = reject
    do_GET = do_POST = do_PATCH = do_PUT = forward_local


def browser_slice(fixture, chromium, evidence_dir=None):
    from playwright.sync_api import sync_playwright

    origin = fixture["origin"]
    proxy = ThreadingHTTPServer(("127.0.0.1", 0), LoopbackProxy)
    proxy.origin = urlsplit(origin)
    proxy.denied = []
    worker = Thread(target=proxy.serve_forever, daemon=True)
    worker.start()
    opener = build_opener(ProxyHandler({}))

    def evidence():
        with opener.open(origin + "/__fixture/verification", timeout=5) as response:
            return json.load(response)

    init = """
window.__fixtureQA = { workers: 0, camera: 0, clipboard: [], shares: 0 };
if (window.Worker) {
  window.Worker = new Proxy(window.Worker, {
    construct(t, a) { window.__fixtureQA.workers++; return Reflect.construct(t, a); }
  });
}
if (navigator.mediaDevices) {
  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    value: async () => {
      window.__fixtureQA.camera++;
      throw Error("Fixture cannot access camera");
    }
  });
}
Object.defineProperty(navigator, "clipboard", { value: {
  writeText: async text => {
    window.__fixtureQA.clipboard.push(text);
    throw Error("Fixture intentionally denies OS clipboard");
  }
}});
Object.defineProperty(navigator, "share", { value: async () => {
  window.__fixtureQA.shares++;
  throw Error("Fixture cannot share");
}});
"""
    # Insert only synthetic existing drafts and a local-development identity
    # in the fresh browser. No credentials or real photo are used.
    identity_json = json.dumps(
        {
            "version": 1,
            "user_id": fixture["user_id"],
            "is_anonymous": True,
        }
    )
    drafts_json = json.dumps(fixture["drafts"])
    init += (
        f'localStorage.setItem("snaplist.anon-subject.v1", JSON.stringify({identity_json}));'
        f'if (!localStorage.getItem("snaplist.drafts.v1")) '
        f'localStorage.setItem("snaplist.drafts.v1", JSON.stringify({drafts_json}));'
    )
    errors, outbound, downloads, local_requests = [], [], [], []
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                headless=True,
                executable_path=chromium,
                proxy={"server": f"http://127.0.0.1:{proxy.server_port}", "bypass": "127.0.0.1"},
                args=[
                    "--disable-background-networking",
                    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                ],
            )
            context = browser.new_context(
                viewport={"width": 390, "height": 844},
                accept_downloads=False,
                permissions=[],
                service_workers="block",
            )
            context.add_init_script(init)

            def gate(route):
                if route.request.url.startswith(origin + "/"):
                    local_requests.append(urlsplit(route.request.url).path)
                    route.continue_()
                else:
                    outbound.append(route.request.url)
                    route.abort()

            context.route("**/*", gate)
            page = context.new_page()
            page.set_default_timeout(8000)
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("download", lambda download: downloads.append(download.suggested_filename))
            try:
                page.goto(origin + "/fixture-intake.html")
                baseline = evidence()
                assert len(baseline["intake"]) == 2 and not baseline["calls"]
                image = page.get_by_role("img", name="Generated schematic navy tee", exact=False)
                image.wait_for()
                assert image.evaluate("(image) => image.complete && image.naturalWidth === 256")
                if evidence_dir:
                    page.screenshot(path=evidence_dir / "01-generated-intake.png")
                page.get_by_role("button", name="Use generated fixture").click()
                page.get_by_text("Generated item ready for review", exact=True).wait_for(
                    timeout=60000
                )
                seeded = evidence()
                assert len(seeded["intake"]) == 3
                target = seeded["intake"][-1]["item_id"]
                started = [c for c in seeded["calls"] if c["path"] == "/v1/items"]
                assert len(started) == 1 and started[0]["status"] == 202
                assert started[0]["response"]["item_id"] == target
                uploads = [c for c in seeded["calls"] if c["method"] == "PUT"]
                assert len(uploads) == 1 and uploads[0]["status"] == 201
                assert uploads[0]["request"]["sha256"] == seeded["intake"][-1]["source_sha256"]
                polled = [
                    c["response"]["state"]
                    for c in seeded["calls"]
                    if c["path"] == f"/v1/jobs/{seeded['intake'][-1]['job_id']}"
                ]
                assert polled == ["queued", "done"]
                packs = [c for c in seeded["calls"] if c["path"] == f"/v1/items/{target}"]
                assert len(packs) == 1 and packs[0]["status"] == 200
                process_calls = [c for c in seeded["calls"] if c["path"] == "/__fixture/process"]
                assert len(process_calls) == 1 and process_calls[0]["status"] == 200
                assert process_calls[0]["request"] == {
                    "item_id": target,
                    "job_id": seeded["intake"][-1]["job_id"],
                }
                assert page.evaluate("window.__fixtureQA.workers") == 0
                assert page.evaluate("window.__fixtureQA.camera") == 0
                page.get_by_role("link", name="Review generated item").click()
                page.get_by_text(
                    "SnapList — Generated image fixture (no real AI)", exact=True
                ).wait_for()
                page.get_by_text("live · anon · Free", exact=True).wait_for()
                page.get_by_role("button", name="Open Review screen (current)").wait_for()
                buttons = page.get_by_role("button", name="Export the item you are reviewing")
                buttons.nth(1).wait_for()
                assert buttons.count() == 2
                page.get_by_text("Condition", exact=True).nth(1).click()
                page.get_by_text("poor", exact=True).click()
                # API PATCH is an actual browser request and repository write.
                page.wait_for_function(
                    """(id) => {
                    const rows = JSON.parse(localStorage.getItem('snaplist.drafts.v1') || '[]');
                    return rows.some(x => x.server_item_id === id &&
                      x.attributes.condition === 'poor');
                }""",
                    arg=target,
                )
                for _ in range(50):
                    if evidence()["second_condition"] == "poor":
                        break
                    time.sleep(0.1)
                verified = evidence()
                assert verified["second_condition"] == "poor"
                assert verified["first_condition"] == "new_with_tags"
                buttons.nth(1).click()
                page.get_by_text("CSV preview", exact=True).wait_for()
                page.get_by_role("button", name="Copy / share CSV").click()
                page.get_by_text("CSV from the server", exact=True).wait_for()
                page.get_by_text("We couldn't copy the CSV.", exact=False).wait_for()
                if evidence_dir:
                    page.screenshot(path=evidence_dir / "02-generated-item-export.png")
                verified = evidence()
                exports = [
                    call
                    for call in verified["calls"]
                    if call["path"] == "/v1/exports" and call["method"] == "POST"
                ]
                assert len(exports) == 1 and exports[0]["status"] == 200
                assert exports[0]["request"] == {"marketplace": "ebay", "item_ids": [target]}
                response = exports[0]["response"]
                assert response["exported"] == [{"item_id": target, "row_index": 0}]
                assert response["refused"] == []
                rows = list(csv.DictReader(io.StringIO(response["csv"])))
                assert len(rows) == 1
                assert rows[0]["*ConditionID"] == "7000"  # actual shared poor-condition mapper
                assert "FixtureBravo" in response["csv"]
                assert "FixtureAlpha" not in response["csv"]
                assert "FixtureForeign" not in response["csv"]
                qa = page.evaluate("window.__fixtureQA")
                assert qa["clipboard"] == [response["csv"]]
                assert qa["workers"] == qa["camera"] == qa["shares"] == 0
                assert not downloads and not errors and not outbound and not proxy.denied
                assert not any("LiveCameraBoundary-" in path for path in local_requests)
                assert not any(path.startswith("/v1/assets/") for path in local_requests)
                assert (
                    page.evaluate('localStorage.getItem("snaplist.demo.export-count.v1")') is None
                )
                assert not verified["rejected_fixture_requests"]
                assert page.get_by_text("Export complete", exact=False).count() == 0
                assert page.get_by_text("Shared / copied. Export again", exact=True).count() == 0
                assert verified["foreign_refused"] == 404
                intake = verified["intake"]
                assert len(intake) == 3
                assert len({row["source_sha256"] for row in intake}) == 3
                assert intake[-1]["item_id"] == target
                picture = urlsplit(rows[0]["PicURL"])
                assert picture.netloc == urlsplit(origin).netloc and picture.scheme == "http"
                assert picture.path == intake[-1]["prettified_path"] and picture.query
                assert all(row["states"] == ["queued", "done"] for row in intake)
                assert all(row["create"] == 202 and row["upload"] == 201 for row in intake)
                assert all(row["model_cost"] is None for row in intake)
                patches = [c for c in verified["calls"] if c["method"] == "PATCH"]
                assert len(patches) == 1 and patches[0]["status"] == 200
                assert patches[0]["path"] == f"/v1/items/{target}/attributes"
                assert patches[0]["request"]["condition"] == "poor"
                # Observe the actual accepted click event, not merely absence
                # of delivery success. Analytics is fire-and-forget.
                for _ in range(50):
                    verified = evidence()
                    clicked = [
                        call
                        for call in verified["calls"]
                        if call["path"] == "/v1/events"
                        and call["request"].get("event") == "export_clicked"
                    ]
                    if clicked:
                        break
                    time.sleep(0.1)
                assert len(clicked) == 1 and clicked[0]["status"] == 202
                assert clicked[0]["request"]["item_id"] == target
                events = [
                    c["request"].get("event")
                    for c in verified["calls"]
                    if c["path"] == "/v1/events" and isinstance(c["request"], dict)
                ]
                assert "export_delivered" not in events
                assert not any(c["status"] >= 400 for c in verified["calls"])
                assert not verified["rejected_fixture_requests"]
                print(
                    json.dumps(
                        {
                            "connected_fixture_slice": "PASS",
                            "generated_jpeg_intake_api_and_worker": "PASS (all three)",
                            "browser_create_upload_poll": "202 / 201 / queued to done",
                            "source_and_processed_asset_digests": "validated",
                            "exported_picture_path": "exact generated item prettified asset",
                            "model_metrics": "not measured; mask and extraction are stubs",
                            "actual_api_patch": 200,
                            "actual_api_export": 200,
                            "actual_export_clicked_event": 202,
                            "exact_second_item": True,
                            "foreign_fixture_denied": 404,
                            "shared_mapper_csv": "validated and shown",
                            "os_delivery": "intentionally denied; no success claimed",
                            "camera_workers_outbound": 0,
                            "browser_page_errors": 0,
                            "browser_fixture": "390x844, explicit test intake form followed by "
                            "unchanged Review and Export",
                        },
                        indent=2,
                    )
                )
            except Exception:
                print("Fixture browser body:", page.locator("body").inner_text()[:2500])
                print("Errors:", errors, "Blocked outbound:", outbound)
                raise
            finally:
                context.close()
                browser.close()
    finally:
        proxy.shutdown()
        proxy.server_close()
        worker.join()


def orchestrate(args):
    assert args.api_python and args.node and args.chromium
    if args.evidence_dir is not None:
        assert args.evidence_dir.is_dir() and not any(args.evidence_dir.iterdir())
    with (
        tempfile.TemporaryDirectory(prefix="snaplist-connected-") as base,
        tempfile.TemporaryDirectory(prefix=".connected-fixture-", dir=ROOT / "apps") as copy,
    ):
        work = Path(base)
        source = Path(copy)
        dist = work / "dist"
        fixture_file = work / "fixture.json"
        dist.mkdir()
        # Fresh process: no .env, provider keys, live DB path, user HOME,
        # ambient proxy or account credentials.
        env = {
            "HOME": str(work),
            "PATH": str(Path(args.node).parent) + ":/usr/bin:/bin",
            "PYTHONPATH": str(ROOT),
            "SNAPLIST_DB": ":memory:",
            "SNAPLIST_FIXTURE_ONLY": "1",
            "SNAPLIST_STORAGE_DIR": str(work / "default-objects"),
            "SNAPLIST_STORAGE_BACKEND": "local",
            "ENV": "local",
        }
        with (work / "backend.log").open("w") as log:
            process = subprocess.Popen(
                [
                    args.api_python,
                    str(Path(__file__).resolve()),
                    "--backend",
                    "--dist",
                    str(dist),
                    "--fixture-file",
                    str(fixture_file),
                ],
                cwd=work,
                env=env,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
            try:
                for _ in range(600):
                    if fixture_file.exists():
                        break
                    if process.poll() is not None:
                        raise RuntimeError((work / "backend.log").read_text())
                    time.sleep(0.1)
                assert fixture_file.exists(), "Fixture backend did not start"
                fixture = json.loads(fixture_file.read_text())
                # Only scratch copy: production source/config remains byte-identical.
                for filename in (
                    "App.tsx",
                    "index.ts",
                    "app.json",
                    "package.json",
                    "metro.config.js",
                    "tsconfig.json",
                    "babel.config.js",
                ):
                    original = MOBILE / filename
                    if original.exists():
                        shutil.copy2(original, source / filename)
                shutil.copytree(MOBILE / "src", source / "src")
                (source / "node_modules").symlink_to(
                    MOBILE / "node_modules", target_is_directory=True
                )
                config = json.loads((source / "app.json").read_text())
                extra = config["expo"]["extra"]
                assert not any(extra.values()), "Only empty baseline configuration is permitted"
                extra["apiBase"] = fixture["origin"]
                (source / "app.json").write_text(json.dumps(config))
                app = (source / "App.tsx").read_text()
                assert app.count("<NavProvider>") == 1
                assert app.count(">SnapList</Text>") == 1
                app = app.replace("<NavProvider>", '<NavProvider initial="review">')
                app = app.replace(
                    ">SnapList</Text>", ">SnapList — Generated image fixture (no real AI)</Text>"
                )
                (source / "App.tsx").write_text(app)
                # Expo Constants embeds extra.apiBase in its transform. A
                # shared Metro cache can reuse an earlier local fixture port;
                # isolate/clear only this disposable build's cache.
                cache = work / "metro-tmp"
                cache.mkdir()
                build_env = {
                    **env,
                    "NODE_PATH": str(ROOT / "node_modules/.pnpm/node_modules"),
                    "TMPDIR": str(cache),
                    "EXPO_OFFLINE": "1",
                    "EXPO_NO_TELEMETRY": "1",
                    "EXPO_NO_DOTENV": "1",
                    "CI": "1",
                }
                subprocess.run(
                    [
                        args.node,
                        str(MOBILE / "node_modules/expo/bin/cli"),
                        "export",
                        "--clear",
                        "--platform",
                        "web",
                        "--output-dir",
                        str(dist),
                        "--max-workers",
                        "2",
                    ],
                    env=build_env,
                    cwd=source,
                    check=True,
                )
                bundles = list(dist.glob("_expo/static/js/web/index-*.js"))
                assert len(bundles) == 1
                assert fixture["origin"] in bundles[0].read_text(), "Stale Expo fixture origin"
                shutil.copy2(MOBILE / "test/fixture-intake.html", dist / "fixture-intake.html")
                browser_slice(fixture, args.chromium, args.evidence_dir)
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                if process.returncode not in (0, -15):
                    print((work / "backend.log").read_text()[-2500:])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", action="store_true")
    parser.add_argument("--dist", type=Path)
    parser.add_argument("--fixture-file", type=Path)
    parser.add_argument("--api-python")
    parser.add_argument("--node")
    parser.add_argument("--chromium")
    parser.add_argument(
        "--evidence-dir", type=Path, help="Optional existing private screenshot directory"
    )
    args = parser.parse_args()
    if args.backend:
        backend(args)
    else:
        orchestrate(args)


if __name__ == "__main__":
    main()
