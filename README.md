# CampusFlow

CampusFlow pairs live campus queue data with real walking times to tell students whether they should leave right now or wait before heading to a busy campus service.

## Problem

Students often discover a long campus queue only after walking across campus. The issue is not only waiting—it is lacking actionable queue timing before committing to the trip.

## Solution

CampusFlow monitors live campus queues and turns queue length, service pace, and walking duration into an immediate departure decision:

- **Leave now** — when walking time matches or exceeds the remaining line.
- **Wait X min, then leave** — with a live suggested departure clock time so you arrive right as the queue clears.

## Features

- **Three Live Campus Services** — Central Library, Cafeteria, and Admin Office with real campus coordinates.
- **Interactive Campus Route Map** — Dual-engine live map supporting Google Maps (when `GOOGLE_MAPS_BROWSER_KEY` is configured), automatic Leaflet + OpenStreetMap tiles out of the box (no API key required), and an offline SVG schematic fallback. Includes live status pins, user location, walking route preview, and Light/Dark map themes.
- **Resilient Realtime Sync** — Connects to Firebase Realtime Database first and automatically falls back to a live Flask Server-Sent Events (`/api/queues/stream`) stream if Firebase rules are restricted or offline.
- **Smart Location Handling** — Resolves live browser GPS in parallel with queue loading, detects off-campus coordinates gracefully, and lets students toggle between Live GPS and Campus Center.
- **Queue Control Panel (`/admin`)** — Live stepper controls (`-5`, `-1`, `+1`, `+5`, `Reset`), editable per-person service pace (`avgServiceSeconds`), one-click scenario presets (*Quiet campus*, *Typical day*, *Lunch rush*, *Exam peak*, *Clear all*), and live previews of what students see.
- **Light & Dark Theme** — Instant theme toggle persisted in `localStorage` with system-preference detection and zero flash on reload.

## Tech Stack

- **Frontend:** HTML5, CSS3 (custom properties, Light/Dark theming), Vanilla ES Modules, Leaflet / Google Maps JS API
- **Backend:** Python 3, Flask, Requests, python-dotenv, Server-Sent Events (SSE)
- **Realtime & Routing:** Firebase Realtime Database (with Flask SSE fallback), Google Maps Routes API (with Haversine walking-route fallback)
- **Deployment:** Vercel (zero-config Flask with `public/` CDN static assets)

## Run Locally

### Linux / macOS

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
python app.py
```

### Windows (PowerShell)

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env
python app.py
```

Open [http://127.0.0.1:5000](http://127.0.0.1:5000) for the student dashboard and [http://127.0.0.1:5000/admin](http://127.0.0.1:5000/admin) for live queue controls.

## Environment Variables

See `.env.example`:

- `GOOGLE_MAPS_API_KEY` *(optional)* — enables Google Maps Routes API for server-side walking duration and distance. Falls back to campus walking-distance estimation automatically when unset.
- `GOOGLE_MAPS_BROWSER_KEY` *(optional)* — enables Google Maps for the interactive map widget. Falls back to Leaflet + OpenStreetMap tiles automatically when unset.
- `HOST`, `PORT`, `FLASK_DEBUG` *(optional)* — local server configuration.

## Tests

```bash
pip install pytest
pytest -v
```
