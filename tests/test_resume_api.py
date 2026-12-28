import json
import os
import subprocess
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4

import pytest
from docx import Document
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject


ROOT = Path(__file__).resolve().parents[1]
RESUME = {
    "fullName": "Jamie Example", "email": None, "phone": None,
    "skills": ["Python"], "experience": [], "education": [],
    "projects": [], "certifications": [],
}


@contextmanager
def run_node(script, ready_prefix, **overrides):
    env = {
        **os.environ, "API_HOST": "127.0.0.1", "API_PORT": "0", "OPENAI_API_KEY": "", "OPENAI_MODEL": "",
        "QUEUE_MODE": "local", **overrides,
    }
    process = subprocess.Popen(
        ["node", f"apps/api/src/{script}"], cwd=ROOT, env=env, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, text=True,
    )
    output = Queue()

    def read_output():
        for line in process.stdout:
            output.put(line.strip())
        output.put(None)

    reader = Thread(target=read_output, daemon=True)
    reader.start()
    try:
        deadline = monotonic() + 15
        preceding_lines = []
        while monotonic() < deadline:
            try:
                line = output.get(timeout=max(0, deadline - monotonic()))
            except Empty:
                break
            if line is None:
                break
            if line.startswith(ready_prefix):
                yield line.removeprefix(ready_prefix)
                return
            preceding_lines.append(line)
        pytest.fail(f"{script} did not start:\n" + "\n".join(preceding_lines))
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        reader.join(timeout=5)
        process.stdout.close()


def run_api(**overrides):
    return run_node("server.js", "Resume API listening at ", **overrides)


def run_worker(**overrides):
    mode = overrides.get("QUEUE_MODE", "local")
    return run_node("worker.js", f"Resume worker polling in {mode} mode", **overrides)


def pdf_fixture(text, drawing=""):
    writer = PdfWriter()
    page = writer.add_blank_page(width=300, height=300)
    font = DictionaryObject({
        NameObject("/Type"): NameObject("/Font"),
        NameObject("/Subtype"): NameObject("/Type1"),
        NameObject("/BaseFont"): NameObject("/Helvetica"),
    })
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
    })
    stream = DecodedStreamObject()
    stream.set_data(f"BT /F1 12 Tf 30 240 Td ({text}) Tj ET\n{drawing}".encode())
    page[NameObject("/Contents")] = writer._add_object(stream)
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def docx_fixture(text):
    document = Document()
    document.add_paragraph(text)
    output = BytesIO()
    document.save(output)
    return output.getvalue()


@pytest.fixture
def providers():
    requests = Queue()
    vercel_retry_attempts = 0

    class Provider(BaseHTTPRequestHandler):
        def do_POST(self):
            nonlocal vercel_retry_attempts
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.put((self.path, request))
            text = request["input"]
            if text == "Vercel retry fixture":
                vercel_retry_attempts += 1
                if vercel_retry_attempts == 1:
                    self.respond(503, {"error": {"message": "Synthetic temporary provider failure"}})
                    return
            part = {"type": "output_text", "text": json.dumps(RESUME), "annotations": []}
            if text == "Refusal fixture":
                part = {"type": "refusal", "refusal": "Synthetic refusal"}
            if text == "Invalid fixture":
                part["text"] = "{}"
            result = {
                "id": "resp_fixture", "object": "response", "status": "completed",
                "output": [{"type": "message", "role": "assistant", "content": [part]}],
            }
            if text == "Incomplete fixture":
                result = {"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"}, "output": []}

            self.respond(200, result)

        def respond(self, status, result):
            payload = json.dumps(result).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture
def configured_api(providers):
    origin, _ = providers
    with run_api() as api, run_worker(OPENAI_API_KEY="test-key", OPENAI_BASE_URL=f"{origin}/v1"):
        yield api


def request_json(request, timeout=15):
    try:
        with urlopen(request, timeout=timeout) as response:
            assert response.headers["Cache-Control"] == "no-store"
            return response.status, json.load(response)
    except HTTPError as error:
        with error:
            assert error.headers["Cache-Control"] == "no-store"
            return error.code, json.load(error)


def post(api, body, content_type, token):
    headers = {"Content-Type": content_type}
    if token is not None:
        headers["X-Resume-Token"] = token
    return request_json(Request(f"{api}/api/resumes", data=body, headers=headers))


def upload(api, filename, data, token):
    boundary = "resume-test-boundary"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        "Content-Type: application/octet-stream\r\n\r\n"
    ).encode() + data + f"\r\n--{boundary}--\r\n".encode()
    return post(api, body, f"multipart/form-data; boundary={boundary}", token)


def get_job(api, job_id, token):
    headers = {"X-Resume-Token": token} if token is not None else {}
    return request_json(Request(f"{api}/api/resumes/{job_id}", headers=headers))


def wait_for_job(api, job_id, token, seen=None):
    deadline = monotonic() + 60
    body = None
    while monotonic() < deadline:
        status, body = get_job(api, job_id, token)
        assert status == 200, body
        assert body["jobId"] == job_id
        if seen is not None:
            seen.add(body["status"])
        if body["status"] in ("ready", "failed"):
            return body
        assert body["status"] in ("queued", "processing", "retrying"), body
        assert "resume" not in body
        sleep(0.1)
    pytest.fail(f"Job {job_id} did not finish. Last response was {body}")


def parse_upload(api, filename, data):
    token = str(uuid4())
    status, body = upload(api, filename, data, token)
    assert status == 202, body
    assert body["status"] == "queued", body
    return wait_for_job(api, body["jobId"], token)


def assert_failed(job, expected_status):
    assert job["status"] == "failed", job
    assert job["errorStatus"] == expected_status
    assert job["error"]
    assert "resume" not in job


def assert_ready(job):
    assert job["status"] == "ready", job
    assert job["resume"] == RESUME


def test_health_and_missing_key():
    with run_api() as api, run_worker():
        with urlopen(f"{api}/api/health", timeout=5) as response:
            assert json.load(response) == {"status": "ok"}
        assert_failed(parse_upload(api, "resume.docx", docx_fixture("Jamie Example")), 503)


def test_upload_queues_with_worker_offline_and_limits_access(providers):
    origin, requests = providers
    token = str(uuid4())
    another_token = str(uuid4())
    data = docx_fixture("Jamie Example")

    with run_api() as api:
        assert upload(api, "resume.docx", data, None)[0] == 400
        status, submitted = upload(api, "resume.docx", data, token)
        assert status == 202
        job_id = submitted["jobId"]
        assert submitted == {"jobId": job_id, "status": "queued"}
        assert get_job(api, job_id, token) == (200, submitted)
        assert get_job(api, job_id, None)[0] == 400
        assert get_job(api, job_id, another_token)[0] == 404
        assert upload(api, "resume.docx", data, token) == (202, submitted)
        assert upload(api, "resume.docx", docx_fixture("Changed resume"), token)[0] == 409
        assert requests.empty()

        with run_worker(OPENAI_API_KEY="test-key", OPENAI_BASE_URL=f"{origin}/v1"):
            ready = wait_for_job(api, job_id, token)
            assert ready == {"jobId": job_id, "status": "ready", "resume": RESUME}
            assert requests.get(timeout=2)[1]["input"] == "Jamie Example"
            assert get_job(api, job_id, another_token)[0] == 404
            assert requests.empty()


def test_vercel_local_broker_delivers_and_retries(providers):
    broker_url = os.environ.get("RESUME_TEST_VERCEL_QUEUE_URL")
    if not broker_url:
        pytest.skip("Set RESUME_TEST_VERCEL_QUEUE_URL to run the Vercel broker test")
    broker = urlsplit(broker_url)
    assert broker.scheme == "http" and broker.hostname == "127.0.0.1" and broker.port, (
        "Use the HTTP origin of the local Vercel Queue broker on 127.0.0.1"
    )
    vercel = {
        "QUEUE_MODE": "vercel",
        "QUEUE_REGION": "iad1",
        "NODE_ENV": "development",
        "VERCEL_CLI_VERSION": "69.10.0",
        "VERCEL_QUEUE_BASE_URL": broker_url,
        "VERCEL_QUEUE_TOKEN": os.environ.get("RESUME_TEST_VERCEL_QUEUE_TOKEN", "vc-dev-token"),
    }
    origin, requests = providers
    token = str(uuid4())
    text = "Vercel retry fixture"

    with run_api(**vercel) as api:
        status, submitted = upload(api, "resume.docx", docx_fixture(text), token)
        assert status == 202, submitted
        job_id = submitted["jobId"]
        assert get_job(api, job_id, token) == (200, {"jobId": job_id, "status": "queued"})
        assert requests.empty()
        with run_worker(**vercel, OPENAI_API_KEY="test-key", OPENAI_BASE_URL=f"{origin}/v1"):
            seen = set()
            assert_ready(wait_for_job(api, job_id, token, seen))
            assert "retrying" in seen
            assert [requests.get(timeout=2)[1]["input"] for _ in range(2)] == [text, text]
            assert requests.empty()


def test_structured_resume(configured_api, providers):
    assert_ready(parse_upload(configured_api, "resume.docx", docx_fixture("  Amélie Example  ")))
    path, request = providers[1].get(timeout=2)
    assert path == "/v1/responses"
    assert request["model"] == "gpt-6-luna"
    assert request["reasoning"] == {"effort": "none"}
    assert request["input"] == "Amélie Example"
    assert request["store"] is False
    assert request["text"]["format"]["strict"] is True
    assert providers[1].empty()


def test_normalize_skills(configured_api, providers, monkeypatch):
    skills = [
        " ReactJS ", "react.js", "React  JS", "React", "NextJS", "next.js", "React Native",
        "node js", "Node.js", "JS", "ECMAScript", "Java", "Postgres", "postgresql", "k8s",
        "C", "C++", "C#", "CSharp", "  ", "Custom Tool", "custom tool",
    ]
    monkeypatch.setitem(RESUME, "skills", skills)
    body = parse_upload(configured_api, "resume.docx", docx_fixture(", ".join(skills)))
    assert body["status"] == "ready", body
    assert body["resume"]["skills"] == [
        "React", "Next.js", "React Native", "Node.js", "JavaScript", "Java", "PostgreSQL",
        "Kubernetes", "C", "C++", "C#", "Custom Tool",
    ]
    assert providers[1].qsize() == 1


def test_self_ratings(configured_api, providers, monkeypatch):
    monkeypatch.setitem(RESUME, "skills", ["Python", "React"])
    marks = "Python ★★★★☆\nReactJS ● ● ○ ○ ○\nJava ■■■□□\nReact Native ★★☆☆☆\nPython ★★★★"
    job = parse_upload(configured_api, "symbols.docx", docx_fixture(marks))
    assert job["resume"]["selfRatings"] == [
        {"skill": "Python", "source": "symbols", "value": 4, "scale": 5},
        {"skill": "React", "source": "symbols", "value": 2, "scale": 5},
    ]
    drawing = "0.8 g 100 240 100 8 re f 0 g 100 240 70 8 re f"
    job = parse_upload(configured_api, "bar.pdf", pdf_fixture("Python", drawing))
    assert job["resume"]["selfRatings"] == [
        {"skill": "Python", "source": "estimated bar", "value": 70, "scale": 100}
    ]
    assert providers[1].qsize() == 2


def test_document_formats(configured_api, providers):
    document = Document()
    document.sections[0].header.paragraphs[0].text = "jamie@example.org"
    document.add_paragraph("Jamie Example")
    document.add_table(rows=1, cols=1).cell(0, 0).text = "Built SQL dashboards"
    document.sections[0].footer.paragraphs[0].text = "Python certificate"
    docx = BytesIO()
    document.save(docx)

    for filename, data, text in [
        ("resume.pdf", pdf_fixture("Jamie Example"), "Jamie Example"),
        ("resume.docx", docx.getvalue(), "jamie@example.org\nJamie Example\nBuilt SQL dashboards\nPython certificate"),
    ]:
        assert_ready(parse_upload(configured_api, filename, data))
        assert providers[1].get(timeout=2)[1]["input"] == text


@pytest.mark.parametrize("has_text", [True, False])
def test_pdf_with_scanned_page(configured_api, providers, has_text):
    from pypdf import PdfReader

    scan = ROOT / "demo-resumes" / "04-nina-patel-scanned.pdf"
    writer = PdfWriter()
    if has_text:
        writer.append(PdfReader(BytesIO(pdf_fixture("Jamie Example"))))
    writer.append(PdfReader(scan))
    output = BytesIO()
    writer.write(output)
    job = parse_upload(configured_api, "mixed.pdf", output.getvalue())
    if has_text:
        assert_ready(job)
        assert providers[1].get(timeout=2)[1]["input"] == "Jamie Example"
    else:
        assert_failed(job, 422)
    assert providers[1].empty()


def test_bad_uploads(configured_api, providers):
    assert post(configured_api, b"not multipart", "text/plain", str(uuid4()))[0] == 400
    assert post(configured_api, b"malformed", "multipart/form-data", str(uuid4()))[0] == 400
    for filename, data, status in [
        ("resume.pdf", b"", 400),
        ("resume.txt", b"unsupported", 415),
        ("resume.rtf", b"unsupported", 415),
        ("resume.doc", b"unsupported", 415),
        ("resume.pdf", b"x" * (10 * 1024 * 1024 + 1), 413),
    ]:
        actual, body = upload(configured_api, filename, data, str(uuid4()))
        assert actual == status
        assert body["error"]

    for filename, data in [
        ("resume.docx", docx_fixture(" ")),
        ("resume.docx", docx_fixture("x" * 80_001)),
        ("resume.pdf", b"corrupt"),
    ]:
        assert_failed(parse_upload(configured_api, filename, data), 422)
    assert providers[1].empty()


def test_upload_at_size_limit(configured_api, providers):
    body = parse_upload(configured_api, "resume.pdf", b"x" * (10 * 1024 * 1024))
    assert_failed(body, 422)
    assert "Could not read" in body["error"]
    assert providers[1].empty()


def test_provider_failures_allow_another_upload(configured_api, providers):
    for text, status in [("Refusal fixture", 422), ("Incomplete fixture", 502), ("Invalid fixture", 502)]:
        assert_failed(parse_upload(configured_api, "resume.docx", docx_fixture(text)), status)
        assert providers[1].get(timeout=2)[1]["input"] == text
    assert_ready(parse_upload(configured_api, "resume.docx", docx_fixture("Jamie Example")))
