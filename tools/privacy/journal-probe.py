# SPDX-License-Identifier: EUPL-1.2
# SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

"""Check the scratch journal's Valkey, run with the deploy files' settings, in an owned disposable container.

Requires Docker and Node with the repository's packages installed: the node's own journal writer makes the writes
that are checked. The container listens on a loopback port only; it and its anonymous volume are removed even when
a check fails. What a container cannot show is printed as NOT CHECKED.
"""

import pathlib
import secrets
import subprocess
import uuid

IMAGE = "valkey/valkey:9.2.1@sha256:1b0f8bddc9e92cfb06880738844dcfab84133c7b6a4825f5379cfcd7b8d53c70"
journal_driver = pathlib.Path(__file__).parent / "src" / "journal-probe.ts"
container_name = "petitions-journal-probe-" + uuid.uuid4().hex[:10]
password = secrets.token_hex(16)
deleted_marker = "probe-deleted-" + uuid.uuid4().hex
kept_marker = "probe-kept-" + uuid.uuid4().hex

# The command line of compose.yaml and kubernetes/app.yaml, there with the node's password from its secret.
valkey_command = [
    "valkey-server",
    "--appendonly", "yes",
    "--appendfsync", "always",
    "--save", "",
    "--aof-timestamp-enabled", "no",
    "--maxmemory-policy", "noeviction",
    "--protected-mode", "no",
    "--user", "default", "on", "nopass", "-@all", "+ping",
    "--user", "node", "on", ">" + password, "~*", "-@all",
    "+config|get", "+info", "+keys", "+lrange", "+rpush", "+del", "+bgrewriteaof", "+set", "+get",
]


def run_command(*arguments):
    return subprocess.check_output(arguments, text=True).strip()


def in_volume(script):
    """Runs `script` beside the stopped container's files."""
    return subprocess.check_output(
        ["docker", "run", "--rm", "--volumes-from", container_name, IMAGE, "sh", "-c", script]
    )


def wait_until_ready():
    for _ in range(100):
        result = subprocess.run(
            ["docker", "exec", container_name, "valkey-cli", "ping"], capture_output=True, text=True
        )
        if result.stdout.strip() == "PONG":
            return
        subprocess.run(["sleep", "0.1"])
    raise RuntimeError("Valkey did not become ready")


try:
    run_command(
        "docker", "run", "-d", "--name", container_name, "-p", "127.0.0.1::6379", "-v", "/data",
        "--read-only", "--user", "999:999", "--cap-drop", "ALL", IMAGE, *valkey_command,
    )
    wait_until_ready()
    port = run_command("docker", "port", container_name, "6379/tcp").splitlines()[0].rsplit(":", 1)[1]
    url = f"valkey://node:{password}@127.0.0.1:{port}"
    print(run_command("node", str(journal_driver), url, container_name, deleted_marker, kept_marker), flush=True)

    # A clean stop is when Valkey would write a snapshot if it were configured to.
    run_command("docker", "stop", container_name)
    top_level = in_volume("ls -A /data").decode().split()
    assert top_level == ["appendonlydir"], top_level
    print("SNAPSHOTS none: after a clean stop /data holds only the log's directory", flush=True)

    manifest = in_volume("cat /data/appendonlydir/appendonly.aof.manifest").decode()
    live = sorted(line.split()[1] for line in manifest.splitlines())
    on_disk = sorted(in_volume("ls -A /data/appendonlydir").decode().split())
    assert on_disk == sorted(live + ["appendonly.aof.manifest"]), (on_disk, manifest)
    print("LIVE FILES", " ".join(live), "and no older file left beside them", flush=True)

    contents = in_volume("cat /data/appendonlydir/appendonly.aof.*")
    assert kept_marker.encode() in contents, "the kept slot's record is not in the files"
    assert deleted_marker.encode() not in contents, "the deleted slot's record is still in the files"
    print("DELETED SLOT in no file; the slot written after it is there", flush=True)
    assert b"#TS:" not in contents
    print("TIMESTAMPS none in the log (no #TS annotation)", flush=True)
    if live[0].endswith(".rdb") and b"ctime" in contents:
        print("NOTE the base file names the time of its rewrite (RDB 'ctime'), as its own file dates do", flush=True)

    print("FILESYSTEM what the container sees of each file's dates:", flush=True)
    print(in_volume("cd /data/appendonlydir && stat -c '  %n size %s modified %y changed %z' *").decode(), flush=True)
    print(
        "NOT CHECKED the host filesystem's journal, which keeps copies of these files' inodes with their dates; "
        "the freed blocks of the files the rewrite removed; the drive's own cells; swap. A container cannot read "
        "them.",
        flush=True,
    )
finally:
    subprocess.run(["docker", "rm", "-fv", container_name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
