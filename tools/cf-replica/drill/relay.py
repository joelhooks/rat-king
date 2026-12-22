import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import signal
import sqlite3
import subprocess
import sys
import time
import uuid

TARGET = "target:rat-king-replica-snapshots/"
BACKLOG = ("pending", "poison", "inspect", "challenge")
SLACK_NS = 2_000_000_000


class Stop(Exception):
    pass


def require(holds, reason):
    if not holds:
        raise Stop(reason)


def run(*args):
    done = subprocess.run(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=120,
    )
    require(done.returncode == 0, f"{args[0]} exited {done.returncode}")
    return done.stdout


def rclone(*args):
    return run("rclone", "--config", "/dev/null", *args)


def listed(root, pattern):
    return (
        rclone("lsf", root, "--recursive", "--files-only", "--include", pattern)
        .decode()
        .splitlines()
    )


def record(path, value):
    with path.open("x") as file:
        file.write(value)


def mark(transaction):
    return f"0000000000000001:{transaction:016x}"


def filename(transaction):
    return f"{transaction:016x}-{transaction:016x}.ltx"


def relay(root, mode, lines):
    log = root / f"{mode}.log"
    with log.open("xb") as output:
        done = subprocess.run(
            ["node", "stacks/cf/feed.ts", mode],
            input=lines,
            stdout=output,
            stderr=subprocess.STDOUT,
            timeout=120,
        )
    require(done.returncode == 0, f"the relay exited {done.returncode}, read {log}")
    return log.read_bytes()


def events(stream):
    held = b""
    for line in stream:
        if not held and not line.strip():
            continue
        held += line
        whole = line.rstrip() == b"}" or (held == line and line.rstrip().endswith(b"}"))
        if whole:
            yield json.loads(held)
            held = b""


class Drill:
    def __init__(self, root):
        self.root = root
        self.tag = str(uuid.UUID((root / "id").read_text()))
        self.scope = "AuthTokens:" + self.tag.replace("-", "")
        self.name = f"did:web:cfpreview-relay-{self.tag}.test.invalid"
        self.inventory = root / "inventory.json"
        self.cache = root / "cache"
        self.writer = root / "writer"
        self.level = f"cells/{self.scope}/ltx/e1/0000"
        self.source = f"source:faux-cells/{self.level}/"
        self.key = hashlib.sha256(f"AUTH_TOKENS:{self.name}".encode()).hexdigest()

    @property
    def cell(self):
        return {"binding": "AUTH_TOKENS", "name": self.name, "scope": self.scope}

    def plan(self):
        record(self.inventory, json.dumps([self.cell]))
        self.cache.mkdir()
        self.writer.mkdir()
        print("RELAY_PLAN", self.tag, self.scope, self.name)

    def written(self, transaction):
        return (self.writer / "ltx/e1/0000" / filename(transaction)).read_bytes()

    def holds(self, count):
        expected = [f"{self.level}/{filename(n)}" for n in range(1, count + 1)]
        found = sorted(listed("source:faux-cells", f"/cells/{self.scope}/**"))
        require(found == expected, "unexpected source inventory")
        if count > 0:
            stored = rclone("cat", self.source + filename(count))
            require(stored == self.written(count), "source bytes mismatch")

    def drained(self):
        for folder in BACKLOG:
            require(not listed(TARGET, f"/{folder}/**"), f"not empty: {folder}")

    def remote(self, folder):
        return rclone("cat", f"{TARGET}{folder}/{self.key}")

    def applied(self, transaction):
        head = mark(transaction).encode()
        require(
            self.remote("heads") == head and self.remote("applied") == head,
            "remote heads differ",
        )
        self.drained()

    def verify(self, transaction):
        self.drained()
        self.holds(transaction)
        self.applied(transaction)
        event = int((self.root / f"{transaction}.ns").read_text())
        stat = json.loads(
            rclone(
                "lsjson",
                f"{TARGET}applied/{self.key}",
                "--stat",
                "--use-server-modtime",
            )
        )
        stamp = datetime.datetime.fromisoformat(stat["ModTime"].replace("Z", "+00:00"))
        lag = int(stamp.timestamp() * 1000) - event // 1_000_000
        require(lag > -1000 and stamp.timestamp() <= time.time() + 2, "check clocks")
        print(
            "SOURCE_APPLIED_PASS",
            self.name,
            mark(transaction),
            f"filer_ns={event}",
            f"applied={stamp.isoformat()}",
            f"lag_ms={lag}",
            "resolution_ms=1000",
        )

    def write(self, mode, transaction):
        directory = f"/buckets/faux-cells/{self.level}"
        tail = [
            "weed",
            "filer.meta.tail",
            f"-filer={os.environ['REPLICA_FILER']}",
            f"-pathPrefix=/buckets/faux-cells/cells/{self.scope}/",
            "-timeAgo=2m",
        ]

        def expired(*_):
            raise Stop("no filer event within 60 seconds")

        with subprocess.Popen(
            tail,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ) as process:
            try:
                start = time.time_ns()
                run("relay_cell", str(self.writer), mode)
                require(process.poll() is None, "the filer tail exited")
                local = self.writer / "ltx/e1/0000" / filename(transaction)
                rclone(
                    "copyto",
                    str(local),
                    self.source + filename(transaction),
                    "--immutable",
                )
                signal.signal(signal.SIGALRM, expired)
                signal.alarm(60)
                for item in events(process.stdout):
                    notice = item["eventNotification"]
                    entry = notice.get("newEntry") or {}
                    parent = notice.get("newParentPath") or item["directory"]
                    if (
                        parent.rstrip("/") == directory
                        and entry.get("name") == filename(transaction)
                    ):
                        break
                else:
                    raise Stop("the filer tail ended without the event")
            finally:
                signal.alarm(0)
                if process.poll() is None:
                    process.kill()
        event = int(item["tsNs"])
        require(
            not notice.get("oldEntry")
            and not entry.get("isDirectory")
            and start - SLACK_NS <= event <= time.time_ns() + SLACK_NS,
            "invalid source event",
        )
        return event, item

    def step(self, mode, transaction):
        self.drained()
        self.holds(transaction - 1)
        if transaction == 1:
            for folder in ("heads", "applied"):
                found = listed(TARGET, f"/{folder}/{self.key}")
                require(not found, "the cell already has a head")
        else:
            require(
                os.getenv("REPLICA_SEED_FRESH") == self.tag,
                "set REPLICA_SEED_FRESH only after CELL_FRESH_PASS on the seed",
            )
            self.applied(1)
        record(self.root / f"{mode}.started", self.tag)
        event, item = self.write(mode, transaction)
        record(self.root / f"{transaction}.ns", str(event))
        self.holds(transaction)
        print("FILER_CREATE_PASS", self.scope, mark(transaction), event, flush=True)

        if transaction == 1:
            log = relay(self.root, "seed", b"")
        else:
            log = relay(self.root, "tail", (json.dumps(item) + "\n").encode())
            cursor = (self.cache / "resume-ns").read_text()
            require(cursor == str(event), "wrong cursor")
        require(
            log.count(b"REPLICA_PUBLISHED") == 1
            and self.remote("heads") == mark(transaction).encode(),
            "publication not confirmed",
        )
        self.restored(transaction)
        elapsed = (time.time_ns() - event) // 1_000_000
        print(
            "RELAY_PUBLISHED_PASS",
            self.name,
            mark(transaction),
            f"event_to_readback_ms={elapsed}",
        )

    def restored(self, transaction):
        heads = list(self.cache.glob("*/head"))
        require(
            len(heads) == 1 and heads[0].read_text() == mark(transaction),
            "wrong local head",
        )
        image = (heads[0].parent / mark(transaction)).as_uri()
        with sqlite3.connect(f"{image}?mode=ro&immutable=1", uri=True) as db:
            rows = db.execute("SELECT * FROM tokens").fetchall()
        value = "original" if transaction == 1 else "after"
        require(rows == [("fixture", value, 100)], "restored row mismatch")


def main():
    os.umask(0o077)
    require(len(sys.argv) >= 3, "usage: relay.py <mode> <scratch> [run id]")
    mode, base, *extra = sys.argv[1:]
    root = pathlib.Path(base)
    checkout = pathlib.Path(__file__).resolve().parents[3]
    require(
        root.is_absolute()
        and root.resolve() == root
        and not root.is_relative_to(checkout),
        "pass an absolute scratch path outside the checkout",
    )
    if mode == "plan":
        root.mkdir(mode=0o700)
        record(root / "id", str(uuid.uuid4()))
    require(
        root.stat().st_uid == os.getuid() and root.stat().st_mode & 0o077 == 0,
        "the scratch directory must be private",
    )
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        drill = Drill(root)
        if mode == "plan":
            drill.plan()
            return
        require(json.loads(drill.inventory.read_text()) == [drill.cell], "inventory changed")
        require(
            os.getenv("REPLICA_FEED_APPROVED") == "true" and extra == [drill.tag],
            "set REPLICA_FEED_APPROVED=true and pass the run id",
        )
        for remote in ("SOURCE", "TARGET"):
            require(
                os.getenv(f"RCLONE_CONFIG_{remote}_TYPE") == "s3",
                "configure the source and target S3 remotes",
            )
            os.environ[f"RCLONE_CONFIG_{remote}_NO_CHECK_BUCKET"] = "true"
        os.environ["REPLICA_SCRATCH"] = str(drill.cache)
        os.environ["REPLICA_INVENTORY"] = str(drill.inventory)
        os.chdir(checkout)
        if mode in ("verify-seed", "verify-delta"):
            drill.verify(1 if mode == "verify-seed" else 2)
            return
        require(mode in ("seed", "delta"), "unknown mode")
        require(os.getenv("REPLICA_FILER"), "set REPLICA_FILER to host:port")
        drill.step(mode, 1 if mode == "seed" else 2)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        reason = str(error) if isinstance(error, Stop) else type(error).__name__
        print("RELAY_STOP", reason, "(keep the scratch directory and inspect it)")
        sys.exit(1)
