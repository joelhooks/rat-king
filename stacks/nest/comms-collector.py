import json
import os
import sys

config = json.load(sys.stdin)
cut = config["cut"]


def emit(value):
    print(json.dumps(value), flush=True)


def fail(code, reason):
    print(reason, file=sys.stderr, flush=True)
    sys.exit(code)


if not config.get("onlyQuarantine", False):
    try:
        source = open(config["receipts"])
    except FileNotFoundError:
        fail(3, "Missing receipts file")
    except (PermissionError, IsADirectoryError):
        fail(5, "Receipts file not readable")
    with source:
        try:
            for line in source:
                emit({"kind": "receipt", "line": line})
        except UnicodeDecodeError:
            fail(6, "Receipts file is not text")

if config.get("skipQuarantine", False):
    sys.exit(0)

if not os.path.isdir(config["quarantine"]):
    fail(4, "Missing quarantine directory")

for root, _, files in os.walk(config["quarantine"]):
    for name in files:
        if os.stat(os.path.join(root, name)).st_mtime > cut:
            emit({"kind": "quarantine"})
