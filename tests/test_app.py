import json
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app as campusflow


@pytest.fixture
def client():
    campusflow.app.config["TESTING"] = True
    campusflow.queue_store.apply_preset("default")
    with campusflow.app.test_client() as test_client:
        yield test_client


def test_pages_and_static_assets_load(client):
    index_res = client.get("/")
    assert index_res.status_code == 200
    assert b"CampusFlow" in index_res.data
    assert b'id="theme-toggle"' in index_res.data
    assert b'id="campus-map"' in index_res.data

    admin_res = client.get("/admin")
    assert admin_res.status_code == 200
    assert b"Queue control" in admin_res.data
    assert b'id="theme-toggle"' in admin_res.data

    for asset in (
        "/style.css",
        "/app.js",
        "/admin.js",
        "/map.js",
        "/firebase.js",
        "/theme.js",
    ):
        res = client.get(asset)
        assert res.status_code == 200, f"Static asset {asset} failed to load"


def test_health_and_real_campus_coordinates(client):
    health = client.get("/api/health").get_json()
    assert health["status"] == "ok"
    assert health["locations"] == 3

    loc_res = client.get("/api/locations")
    assert loc_res.status_code == 200
    payload = loc_res.get_json()

    assert payload["campusCenter"]["lat"] != 0.0
    for loc_id in ("library", "cafeteria", "admin"):
        loc = payload["locations"][loc_id]
        assert loc["lat"] != 0.0
        assert loc["lng"] != 0.0
        assert campusflow.valid_destination_coordinates(loc)


def test_recommend_leave_now_and_wait(client):
    # Low queue at library -> LEAVE_NOW
    go_res = client.post(
        "/api/recommend",
        json={
            "locationId": "library",
            "count": 2,
            "avgServiceSeconds": 60,
            "latitude": 16.4632,
            "longitude": 80.5064,
            "originMode": "campus",
        },
    )
    assert go_res.status_code == 200
    go_data = go_res.get_json()
    assert go_data["action"] == "LEAVE_NOW"
    assert go_data["headline"] == "LEAVE NOW"
    assert go_data["distanceMeters"] is not None
    assert go_data["distanceMeters"] > 0
    assert go_data["offCampus"] is False

    # Heavy queue at cafeteria -> WAIT
    wait_res = client.post(
        "/api/recommend",
        json={
            "locationId": "cafeteria",
            "count": 24,
            "avgServiceSeconds": 45,
            "latitude": 16.4632,
            "longitude": 80.5064,
        },
    )
    assert wait_res.status_code == 200
    wait_data = wait_res.get_json()
    assert wait_data["action"] == "WAIT"
    assert wait_data["leaveInMinutes"] > 1
    assert wait_data["headline"].startswith("WAIT ")
    assert wait_data["crowdLevel"] == "high"
    assert wait_data["source"] == "gps_estimate"


def test_recommend_off_campus_falls_back_to_campus_center(client):
    res = client.post(
        "/api/recommend",
        json={
            "locationId": "admin",
            "count": 8,
            "avgServiceSeconds": 120,
            "latitude": 28.6139,
            "longitude": 77.2090,
        },
    )
    assert res.status_code == 200
    data = res.get_json()
    assert data["offCampus"] is True
    assert data["walkMinutes"] < 20
    assert data["source"] == "campus_estimate"


def test_recommend_validation_rejects_bad_inputs(client):
    # Invalid location
    assert client.post("/api/recommend", json={"locationId": "gym", "count": 3}).status_code == 400
    # Negative count
    assert client.post("/api/recommend", json={"locationId": "library", "count": -1}).status_code == 400
    # Boolean count must be rejected
    assert client.post("/api/recommend", json={"locationId": "library", "count": True}).status_code == 400
    # Non-finite number
    assert client.post("/api/recommend", json={"locationId": "library", "count": "inf"}).status_code == 400

    # Omitting avgServiceSeconds uses default service pace rather than 0
    res = client.post("/api/recommend", json={"locationId": "admin", "count": 10})
    assert res.status_code == 200
    data = res.get_json()
    assert data["avgServiceSeconds"] == 120
    assert data["queueWaitMinutes"] == 20.0


def test_google_routes_integration_and_fallback(client, monkeypatch):
    monkeypatch.setenv("GOOGLE_MAPS_API_KEY", "test-fake-key")

    mock_response = MagicMock()
    mock_response.raise_for_status.return_value = None
    mock_response.json.return_value = {
        "routes": [{"duration": "270s", "distanceMeters": 360}]
    }

    with patch("app.requests.post", return_value=mock_response):
        res = client.post(
            "/api/recommend",
            json={
                "locationId": "library",
                "count": 12,
                "avgServiceSeconds": 60,
                "latitude": 16.4632,
                "longitude": 80.5064,
            },
        )
        assert res.status_code == 200
        data = res.get_json()
        assert data["source"] == "google_routes"
        assert data["walkMinutes"] == 4.5
        assert data["distanceMeters"] == 360

    # When Google Routes errors, cleanly falls back to campus walking estimate
    with patch("app.requests.post", side_effect=RuntimeError("network error")):
        res = client.post(
            "/api/recommend",
            json={
                "locationId": "library",
                "count": 12,
                "avgServiceSeconds": 60,
                "latitude": 16.4632,
                "longitude": 80.5064,
            },
        )
        assert res.status_code == 200
        data = res.get_json()
        assert data["source"] == "gps_estimate"
        assert data["walkMinutes"] >= 1.0


def test_queue_mutations_presets_and_sse_stream(client):
    initial = client.get("/api/queues").get_json()
    assert set(initial.keys()) == {"library", "cafeteria", "admin"}

    # Increment delta
    inc = client.post("/api/queues/library", json={"delta": 3})
    assert inc.status_code == 200
    assert inc.get_json()["queue"]["count"] == initial["library"]["count"] + 3

    # Decrement clamps at 0
    dec = client.post("/api/queues/library", json={"delta": -500})
    assert dec.status_code == 200
    assert dec.get_json()["queue"]["count"] == 0

    # Set exact count & avgServiceSeconds
    upd = client.post(
        "/api/queues/cafeteria",
        json={"count": 15, "avgServiceSeconds": 50},
    )
    assert upd.status_code == 200
    assert upd.get_json()["queue"]["count"] == 15
    assert upd.get_json()["queue"]["avgServiceSeconds"] == 50

    # Reject bad queue payloads
    assert client.post("/api/queues/library", json={}).status_code == 400
    assert client.post("/api/queues/library", json={"delta": 1.5}).status_code == 400
    assert client.post("/api/queues/library", json={"avgServiceSeconds": 2}).status_code == 400
    assert client.post("/api/queues/unknown", json={"delta": 1}).status_code == 400

    # Presets
    preset_res = client.post("/api/queues/preset", json={"preset": "lunch_rush"})
    assert preset_res.status_code == 200
    assert preset_res.get_json()["queues"]["cafeteria"]["count"] == 28

    assert client.post("/api/queues/preset", json={"preset": "nonexistent"}).status_code == 400

    # SSE stream emits initial state immediately
    sse = client.get("/api/queues/stream")
    assert sse.status_code == 200
    assert sse.mimetype == "text/event-stream"
    first_chunk = next(sse.response).decode("utf-8")
    assert first_chunk.startswith("data: ")
    parsed = json.loads(first_chunk.removeprefix("data: ").strip())
    assert parsed["cafeteria"]["count"] == 28
    sse.close()


def test_vercel_sse_returns_single_snapshot(client, monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    res = client.get("/api/queues/stream")
    assert res.status_code == 200
    assert res.mimetype == "text/event-stream"
    body = res.get_data(as_text=True)
    assert "retry: 3000" in body
    assert "data: " in body
