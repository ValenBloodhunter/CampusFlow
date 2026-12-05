import json
import math
import os
import queue
import re
import threading
import time
from copy import deepcopy

import requests
from dotenv import load_dotenv
from flask import Flask, Response, jsonify, render_template, request, stream_with_context

load_dotenv()

app = Flask(
    __name__,
    static_folder="public",
    static_url_path="",
)

ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes"

CAMPUS_CENTER = {
    "name": "Campus Center",
    "lat": 16.4632,
    "lng": 80.5064,
}

# Campus proximity radius (meters). Origins farther than this are treated as off-campus
# so walking estimates stay meaningful instead of reporting multi-hour walks.
CAMPUS_RADIUS_METERS = 5000.0
WALK_DETOUR_FACTOR = 1.25
WALK_SPEED_METERS_PER_MIN = 80.0

LOCATIONS = {
    "library": {
        "id": "library",
        "name": "Central Library",
        "shortName": "Library",
        "code": "LIB",
        "description": "Reading halls, book issue, and return counters.",
        "lat": 16.46182954128046,
        "lng": 80.50574007336999,
        "fallbackWalkMinutes": 5,
        "defaultAvgServiceSeconds": 60,
    },
    "cafeteria": {
        "id": "cafeteria",
        "name": "Cafeteria",
        "shortName": "Cafeteria",
        "code": "CAF",
        "description": "Main dining counters and express coffee bar.",
        "lat": 16.465005386580685,
        "lng": 80.50748244678864,
        "fallbackWalkMinutes": 4,
        "defaultAvgServiceSeconds": 45,
    },
    "admin": {
        "id": "admin",
        "name": "Admin Office",
        "shortName": "Admin",
        "code": "ADM",
        "description": "Registrar, student IDs, and academic records.",
        "lat": 16.46471098168453,
        "lng": 80.5077337311542,
        "fallbackWalkMinutes": 7,
        "defaultAvgServiceSeconds": 120,
    },
}

QUEUE_PRESETS = {
    "default": {
        "library": {"count": 4, "avgServiceSeconds": 60},
        "cafeteria": {"count": 14, "avgServiceSeconds": 45},
        "admin": {"count": 9, "avgServiceSeconds": 120},
    },
    "quiet": {
        "library": {"count": 2, "avgServiceSeconds": 60},
        "cafeteria": {"count": 3, "avgServiceSeconds": 45},
        "admin": {"count": 1, "avgServiceSeconds": 120},
    },
    "lunch_rush": {
        "library": {"count": 6, "avgServiceSeconds": 60},
        "cafeteria": {"count": 28, "avgServiceSeconds": 45},
        "admin": {"count": 8, "avgServiceSeconds": 120},
    },
    "exam_peak": {
        "library": {"count": 22, "avgServiceSeconds": 60},
        "cafeteria": {"count": 16, "avgServiceSeconds": 45},
        "admin": {"count": 14, "avgServiceSeconds": 120},
    },
    "reset": {
        "library": {"count": 0, "avgServiceSeconds": 60},
        "cafeteria": {"count": 0, "avgServiceSeconds": 45},
        "admin": {"count": 0, "avgServiceSeconds": 120},
    },
}


class QueueStore:
    """Thread-safe live queue state with SSE pub/sub for resilient realtime updates."""

    def __init__(self):
        self._lock = threading.Lock()
        self._subscribers = set()
        now = int(time.time() * 1000)
        self._queues = {
            loc_id: {
                "count": preset["count"],
                "avgServiceSeconds": preset["avgServiceSeconds"],
                "updatedAt": now,
            }
            for loc_id, preset in QUEUE_PRESETS["default"].items()
        }

    def snapshot(self):
        with self._lock:
            return deepcopy(self._queues)

    def update_location(self, location_id, *, delta=None, count=None, avg_service_seconds=None):
        if location_id not in LOCATIONS:
            raise KeyError(f"Invalid locationId: {location_id}")

        with self._lock:
            entry = self._queues[location_id]
            if count is not None:
                entry["count"] = max(0, int(count))
            elif delta is not None:
                entry["count"] = max(0, int(entry["count"]) + int(delta))

            if avg_service_seconds is not None:
                entry["avgServiceSeconds"] = max(5, int(round(avg_service_seconds)))

            entry["updatedAt"] = int(time.time() * 1000)
            state = deepcopy(self._queues)
            subscribers = list(self._subscribers)

        self._broadcast(subscribers, state)
        return state

    def apply_preset(self, preset_name):
        if preset_name not in QUEUE_PRESETS:
            raise KeyError(f"Unknown preset: {preset_name}")

        preset = QUEUE_PRESETS[preset_name]
        now = int(time.time() * 1000)
        with self._lock:
            for loc_id, values in preset.items():
                self._queues[loc_id] = {
                    "count": values["count"],
                    "avgServiceSeconds": values["avgServiceSeconds"],
                    "updatedAt": now,
                }
            state = deepcopy(self._queues)
            subscribers = list(self._subscribers)

        self._broadcast(subscribers, state)
        return state

    def subscribe(self):
        client_queue = queue.Queue(maxsize=32)
        with self._lock:
            self._subscribers.add(client_queue)
            initial_state = deepcopy(self._queues)
        return client_queue, initial_state

    def unsubscribe(self, client_queue):
        with self._lock:
            self._subscribers.discard(client_queue)

    @staticmethod
    def _broadcast(subscribers, state):
        for client_queue in subscribers:
            try:
                client_queue.put_nowait(state)
            except queue.Full:
                try:
                    client_queue.get_nowait()
                    client_queue.put_nowait(state)
                except queue.Empty:
                    pass


queue_store = QueueStore()


def parse_number(value, field_name, *, minimum=None, maximum=None):
    if isinstance(value, bool):
        raise ValueError(f"{field_name} must be a number")

    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{field_name} must be a number")

    if not math.isfinite(number):
        raise ValueError(f"{field_name} must be finite")

    if minimum is not None and number < minimum:
        raise ValueError(f"{field_name} must be at least {minimum}")

    if maximum is not None and number > maximum:
        raise ValueError(f"{field_name} must be at most {maximum}")

    return number


def parse_google_duration_seconds(value):
    """Parse Google protobuf JSON durations such as '245s' or '245.4s'."""
    if not isinstance(value, str):
        raise ValueError("Google route duration is missing")

    match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)s", value.strip())
    if not match:
        raise ValueError(f"Unexpected Google duration: {value}")

    return float(match.group(1))


def valid_destination_coordinates(location):
    lat = float(location.get("lat", 0.0))
    lng = float(location.get("lng", 0.0))
    return not (lat == 0.0 and lng == 0.0)


def haversine_meters(lat1, lng1, lat2, lng2):
    """Great-circle distance between two lat/lng points in meters."""
    earth_radius_m = 6371000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    delta_phi = math.radians(lat2 - lat1)
    delta_lambda = math.radians(lng2 - lng1)

    a = (
        math.sin(delta_phi / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(delta_lambda / 2.0) ** 2
    )
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return earth_radius_m * c


def estimate_walking_route(origin_lat, origin_lng, location):
    """Estimate campus walking minutes and meters from coordinates."""
    straight_meters = haversine_meters(
        origin_lat,
        origin_lng,
        float(location["lat"]),
        float(location["lng"]),
    )
    walk_meters = max(40, int(round(straight_meters * WALK_DETOUR_FACTOR)))
    walk_minutes = max(1.0, walk_meters / WALK_SPEED_METERS_PER_MIN)
    return walk_minutes, walk_meters


def get_google_walking_route(origin_lat, origin_lng, location):
    """Return (walk_minutes, distance_meters), or raise so caller can fallback."""
    api_key = os.getenv("GOOGLE_MAPS_API_KEY", "").strip()

    if not api_key:
        raise RuntimeError("GOOGLE_MAPS_API_KEY is not configured")

    if not valid_destination_coordinates(location):
        raise RuntimeError("Destination coordinates are still placeholders")

    payload = {
        "origin": {
            "location": {
                "latLng": {
                    "latitude": origin_lat,
                    "longitude": origin_lng,
                }
            }
        },
        "destination": {
            "location": {
                "latLng": {
                    "latitude": float(location["lat"]),
                    "longitude": float(location["lng"]),
                }
            }
        },
        "travelMode": "WALK",
        "computeAlternativeRoutes": False,
        "languageCode": "en-US",
        "units": "METRIC",
    }

    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": api_key,
        "X-Goog-FieldMask": "routes.duration,routes.distanceMeters",
    }

    response = requests.post(
        ROUTES_URL,
        headers=headers,
        json=payload,
        timeout=7,
    )
    response.raise_for_status()

    data = response.json()
    routes = data.get("routes") or []
    if not routes:
        raise RuntimeError("Google Routes returned no route")

    route = routes[0]
    duration_seconds = parse_google_duration_seconds(route.get("duration"))
    distance_meters = route.get("distanceMeters")

    if distance_meters is not None:
        distance_meters = int(distance_meters)

    walk_minutes = max(1.0, duration_seconds / 60.0)
    return walk_minutes, distance_meters


def classify_crowd_level(queue_wait_minutes):
    if queue_wait_minutes <= 5.0:
        return "low"
    if queue_wait_minutes <= 12.0:
        return "moderate"
    return "high"


def build_recommendation(
    location_id,
    count,
    avg_service_seconds,
    walk_minutes,
    distance_meters,
    source,
    *,
    off_campus=False,
):
    queue_wait_minutes = (count * avg_service_seconds) / 60.0
    raw_leave_in = max(0.0, queue_wait_minutes - walk_minutes)

    if raw_leave_in <= 1.0:
        action = "LEAVE_NOW"
        leave_in_minutes = 0.0
        headline = "LEAVE NOW"
    else:
        action = "WAIT"
        leave_in_minutes = raw_leave_in
        headline = f"WAIT {round(raw_leave_in)} MIN, THEN LEAVE"

    location = LOCATIONS[location_id]

    return {
        "locationId": location_id,
        "locationName": location["name"],
        "walkMinutes": round(walk_minutes, 1),
        "distanceMeters": distance_meters,
        "queueWaitMinutes": round(queue_wait_minutes, 1),
        "arrivalWaitMinutes": round(raw_leave_in, 1),
        "leaveInMinutes": round(leave_in_minutes, 1),
        "avgServiceSeconds": round(avg_service_seconds, 1),
        "crowdLevel": classify_crowd_level(queue_wait_minutes),
        "action": action,
        "headline": headline,
        "source": source,
        "offCampus": off_campus,
    }


def _client_bootstrap_config():
    return {
        "campusCenter": CAMPUS_CENTER,
        "campusRadiusMeters": CAMPUS_RADIUS_METERS,
        "locations": LOCATIONS,
    }


@app.route("/")
def index():
    return render_template(
        "index.html",
        google_maps_browser_key=os.getenv("GOOGLE_MAPS_BROWSER_KEY", "").strip(),
        campus_config=_client_bootstrap_config(),
    )


@app.route("/admin")
def admin():
    return render_template(
        "admin.html",
        campus_config=_client_bootstrap_config(),
    )


@app.route("/api/health")
def health():
    return jsonify(
        {
            "status": "ok",
            "locations": len(LOCATIONS),
            "routesConfigured": bool(os.getenv("GOOGLE_MAPS_API_KEY", "").strip()),
        }
    )


@app.route("/api/locations")
def locations():
    return jsonify(_client_bootstrap_config())


@app.route("/api/queues", methods=["GET"])
def get_queues():
    return jsonify(queue_store.snapshot())


@app.route("/api/queues/<location_id>", methods=["POST", "PATCH"])
def update_queue(location_id):
    if location_id not in LOCATIONS:
        return jsonify({"error": "Invalid locationId"}), 400

    body = request.get_json(silent=True) or {}
    delta = body.get("delta")
    count = body.get("count")
    avg_service_seconds = body.get("avgServiceSeconds")

    if delta is None and count is None and avg_service_seconds is None:
        return jsonify({"error": "Provide delta, count, or avgServiceSeconds"}), 400

    try:
        parsed_delta = None
        if delta is not None:
            parsed_num = parse_number(delta, "delta")
            if not parsed_num.is_integer():
                raise ValueError("delta must be an integer")
            parsed_delta = int(parsed_num)

        parsed_count = None
        if count is not None:
            parsed_num = parse_number(count, "count", minimum=0, maximum=500)
            if not parsed_num.is_integer():
                raise ValueError("count must be an integer")
            parsed_count = int(parsed_num)

        parsed_service = None
        if avg_service_seconds is not None:
            parsed_service = parse_number(
                avg_service_seconds,
                "avgServiceSeconds",
                minimum=5,
                maximum=1800,
            )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    queues = queue_store.update_location(
        location_id,
        delta=parsed_delta,
        count=parsed_count,
        avg_service_seconds=parsed_service,
    )
    return jsonify({"locationId": location_id, "queue": queues[location_id], "queues": queues})


@app.route("/api/queues/preset", methods=["POST"])
def apply_queue_preset():
    body = request.get_json(silent=True) or {}
    preset = str(body.get("preset", "")).strip().lower()

    if preset not in QUEUE_PRESETS:
        return jsonify({"error": "Invalid preset", "available": sorted(QUEUE_PRESETS)}), 400

    queues = queue_store.apply_preset(preset)
    return jsonify({"preset": preset, "queues": queues})


@app.route("/api/queues/stream")
def stream_queues():
    # Vercel Serverless Functions have short execution limits and do not support
    # indefinite SSE loops. Return a single snapshot with retry hint on Vercel.
    if os.getenv("VERCEL"):
        snapshot = json.dumps(queue_store.snapshot())
        return Response(
            f"retry: 3000\ndata: {snapshot}\n\n",
            mimetype="text/event-stream",
            headers={"Cache-Control": "no-cache"},
        )

    def event_stream():
        client_queue, initial_state = queue_store.subscribe()
        try:
            yield f"data: {json.dumps(initial_state)}\n\n"
            while True:
                try:
                    state = client_queue.get(timeout=20)
                    yield f"data: {json.dumps(state)}\n\n"
                except queue.Empty:
                    yield ": keep-alive\n\n"
        finally:
            queue_store.unsubscribe(client_queue)

    return Response(
        stream_with_context(event_stream()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@app.route("/api/recommend", methods=["POST"])
def recommend():
    body = request.get_json(silent=True) or {}

    location_id = body.get("locationId")
    if location_id not in LOCATIONS:
        return jsonify({"error": "Invalid locationId"}), 400

    location = LOCATIONS[location_id]

    try:
        count = parse_number(body.get("count"), "count", minimum=0)
        raw_service = body.get("avgServiceSeconds")
        if raw_service is None:
            avg_service_seconds = float(location["defaultAvgServiceSeconds"])
        else:
            avg_service_seconds = parse_number(
                raw_service,
                "avgServiceSeconds",
                minimum=0,
            )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    latitude = body.get("latitude")
    longitude = body.get("longitude")
    origin_mode = str(body.get("originMode", "")).strip().lower()

    walk_minutes = float(location["fallbackWalkMinutes"])
    distance_meters = None
    source = "campus_fallback"
    off_campus = False

    if latitude is not None and longitude is not None:
        try:
            origin_lat = parse_number(latitude, "latitude", minimum=-90, maximum=90)
            origin_lng = parse_number(longitude, "longitude", minimum=-180, maximum=180)

            distance_from_campus = haversine_meters(
                origin_lat,
                origin_lng,
                CAMPUS_CENTER["lat"],
                CAMPUS_CENTER["lng"],
            )

            if distance_from_campus > CAMPUS_RADIUS_METERS:
                off_campus = True
                origin_lat = CAMPUS_CENTER["lat"]
                origin_lng = CAMPUS_CENTER["lng"]

            try:
                walk_minutes, distance_meters = get_google_walking_route(
                    origin_lat,
                    origin_lng,
                    location,
                )
                source = "google_routes"
            except Exception as exc:
                print(f"Routes fallback for {location_id}: {exc}")
                walk_minutes, distance_meters = estimate_walking_route(
                    origin_lat,
                    origin_lng,
                    location,
                )
                if off_campus or origin_mode == "campus":
                    source = "campus_estimate"
                else:
                    source = "gps_estimate"
        except ValueError as exc:
            print(f"Invalid origin coordinates for {location_id}: {exc}")
    else:
        walk_minutes, distance_meters = estimate_walking_route(
            CAMPUS_CENTER["lat"],
            CAMPUS_CENTER["lng"],
            location,
        )
        source = "campus_estimate"

    result = build_recommendation(
        location_id=location_id,
        count=count,
        avg_service_seconds=avg_service_seconds,
        walk_minutes=walk_minutes,
        distance_meters=distance_meters,
        source=source,
        off_campus=off_campus,
    )

    return jsonify(result)


if __name__ == "__main__":
    debug_enabled = os.getenv("FLASK_DEBUG", "false").strip().lower() in {"1", "true", "yes"}
    host = os.getenv("HOST", "127.0.0.1")
    port = int(os.getenv("PORT", "5000"))
    app.run(host=host, port=port, debug=debug_enabled, threaded=True)
