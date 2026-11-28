"""Concurrency probe: hammer the live server from many threads and verify the
snapshot revision is globally monotonic and slot/artifact invariants hold.

Usage: python3 -I tests/live_concurrency_probe.py http://127.0.0.1:5000
Pure standard library, safe to run against the drill server.
"""

from __future__ import annotations

import json
import sys
import threading
import urllib.error
import urllib.request

BASE = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://127.0.0.1:5000"


def call(method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        BASE + path,
        data=data,
        headers={"Content-Type": "application/json"} if data else {},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:  # type: ignore[name-defined]
        return exc.code, json.loads(exc.read().decode())


seen_revisions: list[int] = []
rev_lock = threading.Lock()
failures: list[str] = []


def worker(seed: int) -> None:
    local_max = -1
    for round_ in range(40):
        snap = call("GET", "/api/state")[1]
        rev = snap["revision"]
        with rev_lock:
            seen_revisions.append(rev)
        if rev < local_max:
            failures.append(f"thread {seed}: revision went backwards {local_max} -> {rev}")
        local_max = max(local_max, rev)
        if snap["stats"]["occupied"] > snap["max_slots"]:
            failures.append(f"thread {seed}: slot cap exceeded {snap['stats']}")
        running = [p for p in snap["pods"] if p["state"] == "running"]
        if running:
            pod = running[(seed + round_) % len(running)]
            action = "deliver" if round_ % 2 == 0 else "exit"
            status, body = call("POST", f"/api/pods/{pod['id']}/{action}", {})
            if status not in (200, 409):
                failures.append(f"thread {seed}: unexpected {status} {body}")
            state = body.get("state")
            if state and state["revision"] < rev:
                failures.append(
                    f"thread {seed}: response revision {state['revision']} older than prior {rev}"
                )
            local_max = max(local_max, body.get("state", {}).get("revision", 0))
        else:
            call("POST", "/api/reset", {"total": 6})


def main() -> int:
    call("POST", "/api/reset", {"total": 6})
    threads = [threading.Thread(target=worker, args=(seed,)) for seed in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    snap = call("GET", "/api/state")[1]
    print(f"observed {len(seen_revisions)} snapshots; final revision={snap['revision']}")
    print(f"final stats={snap['stats']}")
    indices = [a["index"] for a in snap["artifacts"]]
    if len(indices) != len(set(indices)):
        failures.append("duplicate tile index in artifact list")
    if snap["stats"]["occupied"] > snap["max_slots"]:
        failures.append("final slot cap exceeded")

    if failures:
        for item in failures[:10]:
            print("FAIL", item)
        print(f"FAILED ({len(failures)} problems)")
        return 1
    print("ALL CONCURRENCY CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
