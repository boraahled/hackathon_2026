from datetime import datetime, timezone
import json
from pathlib import Path
from flask import Flask, jsonify, request
from flask_cors import CORS

app = Flask(__name__)
CORS(app)

BASE_DIR = Path(__file__).resolve().parent
ZONES_FILE = BASE_DIR / "zones.json"
ALERTS_FILE = BASE_DIR / "alerts.json"

latest_vessels = {}


def load_json(path, default):
    if not path.exists():
        return default
    try:
        content = path.read_text(encoding="utf-8").strip()
        return json.loads(content) if content else default
    except json.JSONDecodeError:
        return default


def save_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def point_in_polygon(lat, lng, polygon):
    inside = False
    n = len(polygon)
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        lat_i, lng_i = polygon[i][0], polygon[i][1]
        lat_j, lng_j = polygon[j][0], polygon[j][1]
        intersects = ((lng_i > lng) != (lng_j > lng)) and (
            lat < (lat_j - lat_i) * (lng - lng_i) / ((lng_j - lng_i) or 1e-12) + lat_i
        )
        if intersects:
            inside = not inside
        j = i
    return inside


def is_date_active(zone, timestamp_str):
    date_part = str(timestamp_str or "")[:10]
    start = zone.get("active_from")
    end = zone.get("active_to")
    if start and end:
        return start <= date_part <= end
    return True


@app.get("/health")
def health():
    return jsonify({"status": "ok"})


@app.get("/api/zones")
def get_zones():
    zones = load_json(ZONES_FILE, [])
    return jsonify(zones)


@app.get("/api/alerts")
def get_alerts():
    alerts = load_json(ALERTS_FILE, [])
    return jsonify(list(reversed(alerts)))


@app.get("/api/vessels")
def get_vessels():
    return jsonify(list(latest_vessels.values()))


@app.post("/api/tracking")
def track_vessel():
    payload = request.get_json(silent=True) or {}
    vessel_id = str(payload.get("vessel_id", "UNKNOWN")).strip() or "UNKNOWN"

    try:
        lat = float(payload["lat"])
        lng = float(payload["lng"])
        speed_knots = float(payload["speed_knots"])
    except (KeyError, TypeError, ValueError):
        return jsonify({"error": "lat, lng, and speed_knots must be valid numbers"}), 400

    timestamp = payload.get("timestamp") or datetime.now(timezone.utc).isoformat()
    zones = load_json(ZONES_FILE, [])

    matched_zone = None
    for zone in zones:
        polygon = zone.get("polygon", [])
        if point_in_polygon(lat, lng, polygon) and is_date_active(zone, str(timestamp)):
            matched_zone = zone
            break

    severity = "none"
    reason = "Outside active protected zones"
    alert_created = False
    alert_record = None

    if matched_zone:
        max_speed = float(matched_zone.get("max_speed_knots", 4.0))
        zone_code = matched_zone["id"]
        if speed_knots < max_speed:
            severity = "critical"
            reason = f"Speed {speed_knots:.1f} kts < {max_speed:.1f} kts inside {zone_code}"
            alerts = load_json(ALERTS_FILE, [])
            alert_record = {
                "id": f"ALT-{len(alerts) + 1:04d}",
                "vessel_id": vessel_id,
                "zone_id": zone_code,
                "zone_name": matched_zone["name"],
                "lat": lat,
                "lng": lng,
                "speed_knots": speed_knots,
                "severity": severity,
                "reason": reason,
                "timestamp": timestamp,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            alerts.append(alert_record)
            save_json(ALERTS_FILE, alerts)
            alert_created = True
        else:
            severity = "low"
            reason = f"Transit inside {zone_code} ({speed_knots:.1f} kts >= {max_speed:.1f} kts)"

    vessel_state = {
        "vessel_id": vessel_id,
        "lat": lat,
        "lng": lng,
        "speed_knots": speed_knots,
        "timestamp": timestamp,
        "in_protected_zone": matched_zone is not None,
        "zone_id": matched_zone["id"] if matched_zone else None,
        "severity": severity,
        "reason": reason,
    }
    latest_vessels[vessel_id] = vessel_state

    return jsonify(
        {
            "vessel": vessel_state,
            "alert_created": alert_created,
            "alert": alert_record,
        }
    ), 201 if alert_created else 200


@app.get("/")
def index():
    return jsonify(
        {
            "service": "marine-guard",
            "routes": ["/health", "/api/zones", "/api/alerts", "/api/vessels", "/api/tracking"],
        }
    )


@app.post("/api/reset")
def reset_alerts():
    save_json(ALERTS_FILE, [])
    latest_vessels.clear()
    return jsonify({"status": "reset"})


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=True)