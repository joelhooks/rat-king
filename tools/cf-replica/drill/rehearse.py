import datetime
import fnmatch
import hashlib
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
TARGET = "target:rat-king-replica-snapshots"


def link(root):
    channel = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    return channel, str(root / "sock")


def weed(root):
    if (root / "raw").exists():
        print((root / "raw").read_text(), flush=True)
        time.sleep(60)
        return
    channel, path = link(root)
    channel.bind(path)
    channel.settimeout(10)
    print(channel.recv(4096).decode(), flush=True)


def announce(root, target, file):
    folder = "/buckets/" + target.removeprefix("source:").rsplit("/", 1)[0]
    entry = {
        "name": file.name,
        "isDirectory": False,
        "attributes": {"fileSize": str(file.stat().st_size)},
    }
    text = json.dumps(
        {
            "directory": folder,
            "eventNotification": {
                "oldEntry": None,
                "newEntry": entry,
                "newParentPath": folder,
            },
            "tsNs": str(time.time_ns()),
        },
        indent=2,
    )
    with (root / "seen").open("a") as seen:
        seen.write(text + "\n")
    channel, path = link(root)
    limit = time.monotonic() + 10
    while not os.path.exists(path) and time.monotonic() < limit:
        time.sleep(0.02)
    channel.sendto(text.encode(), path)
    os.unlink(path)


def rclone(root, op, source, *args):
    path = root / source
    if op == "cat":
        sys.stdout.buffer.write(path.read_bytes())
    elif op == "lsf" and "--max-depth" in args:
        print("\n".join(f"{file.name}/" for file in path.iterdir()))
    elif op == "lsf":
        for file in path.rglob("*"):
            name = str(file.relative_to(path))
            if file.is_file() and fnmatch.fnmatch(f"/{name}", args[-1]):
                print(name)
    elif op == "lsjson":
        stamp = path.stat().st_mtime
        when = datetime.datetime.fromtimestamp(stamp, datetime.timezone.utc)
        print(json.dumps({"ModTime": when.isoformat()}))
    elif op == "copy":
        shutil.copytree(path, root / args[0], dirs_exist_ok=True)
    elif op == "copyto":
        copy = root / args[0]
        copy.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, copy)
        if args[0].startswith("source:"):
            announce(root, args[0], copy)
    else:
        sys.exit(1)


def main():
    checkout = HERE.parents[2]
    build = pathlib.Path(os.environ["REPLICA_TEST_BIN"])
    with tempfile.TemporaryDirectory() as folder:
        temp = pathlib.Path(folder).resolve()
        root = temp / "run"
        target = temp / TARGET
        (temp / "source:faux-cells").mkdir()
        target.mkdir()
        bin_ = temp / "bin"
        bin_.mkdir()
        (bin_ / "replica-restore").symlink_to(build / "restore")
        (bin_ / "relay_cell").symlink_to(build / "relay_cell")
        for name in ("weed", "rclone"):
            stub = bin_ / name
            stub.write_text(f'#!/bin/sh\nexec "{sys.executable}" -I "{HERE}/rehearse.py" {name} "$@"\n')
            stub.chmod(0o700)
        env = {
            "FAKE_ROOT": str(temp),
            "HOME": str(temp),
            "PATH": f"{bin_}:{os.environ['PATH']}",
            "RCLONE_CONFIG_SOURCE_TYPE": "s3",
            "RCLONE_CONFIG_TARGET_TYPE": "s3",
            "REPLICA_FEED_APPROVED": "true",
            "REPLICA_FILER": "127.0.0.1:1",
            "TAIL_SECONDS": "8",
            "TMPDIR": str(temp),
        }

        def call(*command, says):
            done = subprocess.run(
                [str(part) for part in command],
                capture_output=True,
                cwd=checkout,
                env=env,
                text=True,
                timeout=90,
            )
            print(done.stdout.strip(), done.stderr.strip())
            passed = done.returncode == 0
            assert says in done.stdout, f"expected {says}"
            assert passed == ("STOP" not in says), done.returncode

        def relay(mode, *args, says):
            call(sys.executable, "-I", HERE / "relay.py", mode, root, *args, says=says)

        def pending():
            return [file for file in (target / "pending").rglob("*") if file.is_file()]

        relay("plan", says="RELAY_PLAN")
        tag = (root / "id").read_text()
        (cell,) = json.loads((root / "inventory.json").read_text())
        key = hashlib.sha256(f"AUTH_TOKENS:{cell['name']}".encode()).hexdigest()
        relay("delta", tag, says="RELAY_STOP unexpected source inventory")

        contract = subprocess.run(
            ["node", "-e", 'import("./apps/mailbox/src/replica.ts").then((r) => process.stdout.write(r.beacon(Date.now())))'],
            capture_output=True,
            check=True,
            cwd=checkout,
            text=True,
        ).stdout
        assert contract
        (target / "contract").write_text(contract)

        for step in ("seed", "delta"):
            if step == "delta":
                relay(step, tag, says="RELAY_STOP set REPLICA_SEED_FRESH")
                env["REPLICA_SEED_FRESH"] = tag
            relay(step, tag, says="RELAY_PUBLISHED_PASS")
            relay(f"verify-{step}", tag, says="RELAY_STOP not empty: pending")
            (cut,) = pending()
            cut.unlink()
            (target / "applied").mkdir(exist_ok=True)
            shutil.copyfile(target / "heads" / key, target / "applied" / key)
            relay(f"verify-{step}", tag, says="SOURCE_APPLIED_PASS")

        raw = ("bash", HERE / "relay-raw.sh", root)
        (temp / "raw").write_text("")
        call(*raw, says="RAW_STOP fewer than two events")
        (temp / "seen").rename(temp / "raw")
        call(*raw, says="RAW_PIPE_PASS events=2")
        assert not pending()
        relay("delta", tag, says="RELAY_STOP")
        print("REHEARSAL_PASS")


if __name__ == "__main__":
    fakes = {"rclone": rclone, "weed": weed}
    if len(sys.argv) == 1:
        main()
    elif sys.argv[1] == "weed":
        weed(pathlib.Path(os.environ["FAKE_ROOT"]))
    else:
        rclone(pathlib.Path(os.environ["FAKE_ROOT"]), *sys.argv[4:])
