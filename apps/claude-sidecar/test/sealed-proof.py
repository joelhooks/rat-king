"""Run the built sidecar against a private, loopback-only TLS fixture."""

import hashlib, http.client, http.server, json, os, pathlib, secrets, select
import ssl, subprocess, sys, tarfile, tempfile, threading, urllib.parse

if not __debug__:
    raise RuntimeError("Enable Python assertions to run the sealed proof")

Path = pathlib.Path
root = Path(__file__).resolve().parents[3]
node, bundle, model = sys.argv[1:4]
pinned = Path(sys.argv[4]).resolve()
astra = model == "gpt-6.3-astra"
with pinned.open("rb") as f:
    assert (
        hashlib.file_digest(f, "sha256").hexdigest()
        == "33dad1ec615a2e08cc78b494f05c110e49916de2c79d78ec8799ebf46b233d29"
    )
os.umask(0o077)
key, marker, bearer = [secrets.token_hex(32) for _ in range(3)]


def clean(value):
    if isinstance(value, str):
        value = value.encode()
    assert key.encode() not in value and marker.encode() not in value


def inspect_process(pid):
    for name in ["cmdline", "environ"]:
        clean(Path("/proc", str(pid), name).read_bytes())


def check_child(pid):
    env = dict(
        entry.split(b"=", 1)
        for entry in Path("/proc", pid, "environ").read_bytes().split(b"\0")
        if entry
    )
    assert b"CREDENTIALS_DIRECTORY" not in env
    assert b"/bin/cat" not in Path("/proc", pid, "cmdline").read_bytes()
    url = urllib.parse.urlsplit(env[b"ANTHROPIC_BASE_URL"].decode())
    assert url.hostname == "127.0.0.1"
    temporary = env[b"RAT_KING_SESSION_BEARER"].decode()
    assert temporary not in (key, bearer)
    for token, route in [
        (None, "/v1/messages"),
        (bearer, "/v1/messages"),
        (temporary, "/other"),
    ]:
        connection = http.client.HTTPConnection(url.hostname, url.port, timeout=3)
        try:
            headers = {"x-api-key": token} if token else {}
            connection.request("POST", route, "{}", headers)
            assert connection.getresponse().status == 403
        finally:
            connection.close()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        seen.append(self.path)
        if self.path not in (
            ("/v1/responses",) if astra else ("/v1/messages", "/v1/messages?beta=true")
        ):
            self.send_error(400)
            return
        body = self.rfile.read(int(self.headers["Content-Length"]))
        clean(body)
        assert json.loads(body)["model"] == model
        assert self.headers.get("authorization") == "Bearer " + key
        assert self.headers.get("x-api-key") is None
        children = (
            Path(f"/proc/{process.pid}/task/{process.pid}/children").read_text().split()
        )
        assert bool(children) != astra
        for pid in children:
            inspect_process(pid)
            check_child(pid)
        verified.append(mode)
        self.send_response(mode)
        self.send_header(
            "content-type", "text/event-stream" if mode == 200 else "application/json"
        )
        if mode == 307:
            self.send_header("location", "/not-allowed")
        self.send_header("x-upstream-detail", marker)
        self.end_headers()
        if mode != 200:
            self.wfile.write(
                json.dumps(
                    {
                        "type": "error",
                        "error": {"type": "permission_error", "message": marker + key},
                    }
                ).encode()
            )
            return
        if astra:
            result = {
                "type": "response.completed",
                "response": {
                    "model": model,
                    "status": "completed",
                    "usage": {"input_tokens": 3, "output_tokens": 2},
                    "output": [
                        {
                            "type": "message",
                            "role": "assistant",
                            "content": [
                                {"type": "output_text", "text": "fixture answer"}
                            ],
                        }
                    ],
                },
            }
            self.wfile.write(
                (
                    "event: response.completed\ndata: " + json.dumps(result) + "\n\n"
                ).encode()
            )
            return
        for event in [
            {
                "type": "message_start",
                "message": {
                    "id": "msg_fixture",
                    "model": model,
                    "type": "message",
                    "role": "assistant",
                    "content": [],
                    "stop_reason": None,
                    "stop_sequence": None,
                    "usage": {"input_tokens": 3, "output_tokens": 0},
                },
            },
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "fixture answer"},
            },
            {"type": "content_block_stop", "index": 0},
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                "usage": {"output_tokens": 2},
            },
            {"type": "message_stop"},
        ]:
            self.wfile.write(
                (
                    "event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n"
                ).encode()
            )


def call(route, token, status, body=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=35)
    try:
        headers = {"Authorization": "Bearer " + token} if token else {}
        connection.request("POST" if body else "GET", route, body, headers)
        response = connection.getresponse()
        output = response.read()
        clean(output)
        clean(str(response.headers))
        outputs.append(output.decode())
        assert response.status == status, (route, response.status, status, len(seen))
        return output
    finally:
        connection.close()


def backup():
    data = work / "data"
    for name in ["seaweedfs", "celld"]:
        (data / name).mkdir(parents=True)
    render = subprocess.check_output(
        [
            node,
            "--input-type=module",
            "-e",
            """
import {hostedVars} from './apps/mailbox/src/bindings.ts';
import {backupScript} from './stacks/nest/backup-script.ts';
const vars=hostedVars({model:'gateway',sidecar:true,gatewayModel:process.argv[1],gatewayUrl:'',documents:'[]',hostedDid:'did:web:test.example.invalid',serviceDid:'did:web:service.example.invalid'});
console.log(JSON.stringify({vars,backupScript}));""",
            model,
        ],
        cwd=root,
    )
    product = json.loads(render)
    variables = product["vars"]
    assert "MODEL_GATEWAY_CREDENTIAL" not in variables
    variables["CLAUDE_SIDECAR_CREDENTIAL"] = bearer
    (data / "seaweedfs" / "worker.json").write_text(json.dumps(variables))
    (data / "celld" / "journal.json").write_text(
        json.dumps([{"answer": x, "mail": {"body": x}} for x in outputs])
    )
    staging = data / (".mailbox-backup-" + secrets.token_hex(16))
    staging.mkdir()
    service = work / "systemctl"
    service.write_text(
        '#!/bin/sh\n[ "$2" = show ] || exit 1\nprintf "ActiveState=inactive\\nResult=success\\n"\n'
    )
    service.chmod(0o700)
    for step in ["snapshot", "pack"]:
        subprocess.run(
            [
                sys.executable,
                "-c",
                product["backupScript"],
                step,
                data,
                work / "unused",
                staging,
            ],
            env={"PATH": str(work) + ":/usr/bin:/bin"},
            check=True,
            stdout=subprocess.PIPE,
        )
    with tarfile.open(staging / "mailbox.tar.gz") as archive:
        members = [x for x in archive if x.isfile()]
        assert len(members) == 2
        for item in members:
            clean(archive.extractfile(item).read())


with tempfile.TemporaryDirectory(
    dir=Path(__file__).resolve().parents[1], prefix=".sealed-test-"
) as tmp:
    work = Path(tmp)
    pem, private = work / "ca.pem", work / "ca.key"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-keyout",
            private,
            "-out",
            pem,
        ],
        check=True,
        stderr=subprocess.DEVNULL,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(pem, private)
    upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    upstream.socket = context.wrap_socket(upstream.socket, server_side=True)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    seen, verified, outputs = [], [], []
    endpoint = "https://127.0.0.1:" + str(upstream.server_port)
    for name, value in [
        ("example-model", key),
        ("bearer", bearer),
        ("endpoint", endpoint),
    ]:
        (work / name).write_text(value)
    (work / "example-model").chmod(0o400)
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": tmp,
        "CREDENTIALS_DIRECTORY": tmp,
        "RAT_KING_SIDECAR_CREDENTIAL_ID": "example-model",
        "RAT_KING_CLAUDE_EXECUTABLE": str(pinned),
        "RAT_KING_MODEL_GATEWAY_ENDPOINT_FILE": str(work / "endpoint"),
        "RAT_KING_SIDECAR_TOKEN_FILE": str(work / "bearer"),
        "RAT_KING_SIDECAR_TEMP_DIR": tmp,
        "NODE_EXTRA_CA_CERTS": str(pem),
        "TMPDIR": tmp,
    }
    process = subprocess.Popen(
        [
            node,
            "--trace-events-enabled",
            "--trace-event-file-pattern=" + str(work / "trace.json"),
            bundle,
            "--sealed",
        ],
        cwd=work,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert select.select([process.stdout], [], [], 8)[0]
        ready = process.stdout.readline()
        clean(ready)
        port = int(json.loads(ready)["baseUrl"].split(":")[-1])
        inspect_process(process.pid)
        body = json.dumps(
            {
                "model": model,
                "stream": True,
                "messages": [{"role": "user", "content": "test"}],
            }
        )
        for token in [None, secrets.token_hex(32)]:
            call("/metrics", token, 401)
            call("/v1/chat/completions", token, 401, body)
            call("/other", token, 401)
        call("/metrics", bearer, 200)
        call("/other", bearer, 404)
        call("/v1/chat/completions", bearer, 400, body.replace(model, "unsupported"))
        assert not seen
        for mode in [200, 403, 307]:
            answer = call(
                "/v1/chat/completions", bearer, 200 if mode == 200 else 400, body
            )
            if mode == 200:
                assert b"fixture answer" in answer and model.encode() in answer
            assert mode in verified, (mode, verified)
        assert verified == [200, 403, 307] and len(seen) == 3
        assert not list(work.glob("rat-king-key-*"))
    finally:
        process.terminate()
        log, err = process.communicate(timeout=8)
        clean(log)
        clean(err)
        upstream.shutdown()
        upstream.server_close()
    assert process.returncode == 0
    trace = (work / "trace.json").read_bytes()
    assert trace
    clean(trace)
    backup()
    print("PASS", model, "pinned", verified, "auth, redirect, containment, backup")
