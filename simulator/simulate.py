import argparse
import json
from pathlib import Path
import random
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
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, json.loads(body) if body else {}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body) if body else {}
        except json.JSONDecodeError:
            parsed = {"raw": body}
        return exc.code, parsed


def load_route(path: Path):
    if not path.exists():
        raise FileNotFoundError(f"Route file not found: {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, list) or not data:
        raise ValueError("Route file must contain a non-empty JSON array.")
    return data


def main():
    parser = argparse.ArgumentParser(description="Simulate AIS/VMS vessel tracking points.")
    parser.add_argument("--base-url", default="http://127.0.0.1:5000", help="Backend base URL")
    parser.add_argument("--route", type=Path, default=DEFAULT_ROUTE_FILE, help="Path to route.json")
    parser.add_argument("--delay", type=float, default=1.5, help="Seconds between points")
    parser.add_argument("--timeout", type=float, default=5.0, help="HTTP request timeout in seconds")
    parser.add_argument("--jitter", type=float, default=0.0, help="Optional lat/lng jitter in degrees for --loop")
    parser.add_argument("--reset", action="store_true", help="Reset backend alerts before starting")
    parser.add_argument("--loop", action="store_true", help="Repeat route continuously")
    args = parser.parse_args()

    base = args.base_url.rstrip("/")

    try:
        route = load_route(args.route)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"[ERROR] Failed to load route: {exc}")
        raise SystemExit(1)

    if args.reset:
        try:
            status, data = post_json(f"{base}/api/reset", {}, timeout=args.timeout)
            print(f"[RESET] HTTP {status} -> {data}")
        except urllib.error.URLError as exc:
            print(f"[RESET ERROR] {exc}")
            raise SystemExit(1)

    round_num = 0
    try:
        while True:
            round_num += 1
            print(f"[ROUND {round_num}] Sending {len(route)} points to {base}/api/tracking")
            for idx, point in enumerate(route, start=1):
                payload = dict(point)
                if args.jitter and round_num > 1:
                    payload["lat"] = round(float(payload["lat"]) + random.uniform(-args.jitter, args.jitter), 5)
                    payload["lng"] = round(float(payload["lng"]) + random.uniform(-args.jitter, args.jitter), 5)

                try:
                    status, data = post_json(f"{base}/api/tracking", payload, timeout=args.timeout)
                    vessel = data.get("vessel") or {}
                    sev = vessel.get("severity", "?")
                    zone_id = vessel.get("zone_id") or "--"
                    alert_flag = "ALERT" if data.get("alert_created") else "ok"
                    print(
                        f"  #{idx} {payload['vessel_id']} ({payload['lat']}, {payload['lng']}) "
                        f"spd={payload['speed_knots']} -> HTTP {status} [{alert_flag}] sev={sev} zone={zone_id}"
                    )
                except urllib.error.URLError as exc:
                    print(f"  #{idx} ERROR sending point: {exc}")

                if idx < len(route):
                    time.sleep(max(0.0, args.delay))
            if not args.loop:
                break
    except KeyboardInterrupt:
        print("\n[STOPPED] Simulation interrupted by user.")


if __name__ == "__main__":
    main()