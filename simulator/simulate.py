import argparse
import json
from pathlib import Path
import time
import urllib.error
import urllib.request

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_ROUTE_FILE = BASE_DIR / "route.json"


def post_json(url, payload, timeout=5):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8")
        return resp.status, json.loads(body) if body else {}


def main():
    parser = argparse.ArgumentParser(description="Simulate AIS/VMS vessel tracking points.")
    parser.add_argument("--base-url", default="http://127.0.0.1:5000", help="Backend base URL")
    parser.add_argument("--route", type=Path, default=DEFAULT_ROUTE_FILE, help="Path to route.json")
    parser.add_argument("--delay", type=float, default=1.5, help="Seconds between points")
    parser.add_argument("--reset", action="store_true", help="Reset backend alerts before starting")
    parser.add_argument("--loop", action="store_true", help="Repeat route continuously")
    args = parser.parse_args()

    base = args.base_url.rstrip("/")
    route = json.loads(args.route.read_text(encoding="utf-8"))

    if args.reset:
        status, data = post_json(f"{base}/api/reset", {})
        print(f"[RESET] {status} -> {data}")

    round_num = 0
    while True:
        round_num += 1
        print(f"[ROUND {round_num}] Sending {len(route)} points to {base}/api/tracking")
        for idx, point in enumerate(route, start=1):
            try:
                status, data = post_json(f"{base}/api/tracking", point)
                alert_flag = "ALERT" if data.get("alert_created") else "ok"
                print(
                    f"  #{idx} {point['vessel_id']} ({point['lat']}, {point['lng']}) "
                    f"spd={point['speed_knots']} -> HTTP {status} [{alert_flag}]"
                )
            except urllib.error.URLError as exc:
                print(f"  #{idx} ERROR sending point: {exc}")
            if idx < len(route):
                time.sleep(args.delay)
        if not args.loop:
            break


if __name__ == "__main__":
    main()