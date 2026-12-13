"""Rebuild the offline exercise from reference.tle and a local JPL DE421 file."""

import argparse
import json
from pathlib import Path

import numpy as np
from skyfield.api import EarthSatellite, load, load_file, wgs84


ROOT = Path(__file__).parent
SITE = (45.04, 38.98)
TARGET = (44.99, 39.33)
MIN_ELEVATION = 10
FOOTPRINT_KM = 48
TARGET_RADIUS_KM = 5


def main(ephemeris):
    source = (ROOT / "reference.tle").read_text().splitlines()
    ts = load.timescale()
    sat = EarthSatellite(source[1], source[2], source[0].strip(), ts)
    station = wgs84.latlon(*SITE, elevation_m=25)
    target = wgs84.latlon(*TARGET)
    planets = load_file(ephemeris)
    origin = round(sat.epoch.utc_datetime().timestamp())

    def sf(seconds):
        return sat.epoch + (seconds - origin) / 86400

    def unix(t):
        return round(t.utc_datetime().timestamp())

    def distance(lat, lon):
        p1, p2 = np.radians(lat), np.radians(TARGET[0])
        delta = np.radians(lon - TARGET[1])
        hav = np.sin((p1 - p2) / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(delta / 2) ** 2
        return 6371 * 2 * np.arcsin(np.sqrt(np.clip(hav, 0, 1)))

    times, types = sat.find_events(station, sf(origin), sf(origin + 12 * 86400), MIN_ELEVATION)
    passes = []
    pending = None
    for when, kind in zip(times, types):
        stamp = unix(when)
        if kind == 0:
            pending = {"start": stamp, "peak": stamp, "max": 0}
        elif kind == 1 and pending:
            elevation = float((sat - station).at(when).altaz()[0].degrees)
            if elevation > pending["max"]:
                pending.update(peak=stamp, max=round(elevation, 1))
        elif kind == 2 and pending:
            pending.update(end=stamp)
            if stamp - pending["start"] >= 70:
                passes.append(pending)
            pending = None

    for index in range(1, len(passes) - 2):
        crossing = passes[index]
        stamps = np.arange(crossing["start"], crossing["end"] + 1)
        moment = sf(stamps)
        loc = wgs84.subpoint(sat.at(moment))
        distances = distance(loc.latitude.degrees, loc.longitude.degrees)
        closest = int(np.argmin(distances))
        if distances[closest] + TARGET_RADIUS_KM > FOOTPRINT_KM:
            continue
        shoot_at = int(stamps[closest])
        sun = float((planets["earth"] + target).at(sf(shoot_at))
                    .observe(planets["sun"]).apparent().altaz()[0].degrees)
        if sun < 12:
            continue
        upload, download, backup = passes[index - 1], passes[index + 1], passes[index + 2]
        break
    else:
        raise SystemExit("No illuminated target crossing found")

    start = upload["start"] - 150
    steps = [
        ("Сеанс загрузки задания", upload["start"], "upload"),
        ("Автономная съёмка", shoot_at, "capture"),
        ("Сеанс выгрузки", download["start"], "download"),
        ("Проверка канала", download["start"] + 12, "outage"),
        ("Проверка приёма кадра", min(download["start"] + 55, download["end"]), "progress"),
        ("Резервный сеанс выгрузки", backup["start"], "download"),
        ("Завершение резервного сеанса", min(backup["start"] + 55, backup["end"]), "progress"),
    ]
    samples = sorted(set(range(start, steps[-1][1] + 1, 25)) | {x[1] for x in steps})
    t = sf(np.asarray(samples))
    point = wgs84.geographic_position_of(sat.at(t))
    al, az, _ = (sat - station).at(t).altaz()
    rows = [[stamp, round(float(lat), 4), round(float(lon), 4), round(float(h), 1),
             round(float(elev), 1), round(float(bearing), 1)]
            for stamp, lat, lon, h, elev, bearing in zip(
                samples, point.latitude.degrees, point.longitude.degrees, point.elevation.km, al.degrees, az.degrees)]
    data = {
        "reference": {"name": source[0].strip(), "epoch": sat.epoch.utc_iso(), "tle": source[1:3]},
        "target": {"name": "Краснодарское водохранилище", "lat": TARGET[0], "lon": TARGET[1],
                   "radius": TARGET_RADIUS_KM, "footprint": FOOTPRINT_KM,
                   "distance": round(float(distances[closest]), 1), "sun": round(sun, 1)},
        "station": {"name": "Краснодар · учебная станция", "lat": SITE[0], "lon": SITE[1],
                    "elevation": MIN_ELEVATION},
        "start": start, "passes": [upload, crossing, download, backup],
        "events": {"upload": upload["start"], "capture": shoot_at, "download": download["start"]},
        "steps": [{"label": label, "time": stamp, "action": action} for label, stamp, action in steps],
        "samples": rows,
    }
    data["sceneBytes"] = (ROOT / "site" / "scene.jpg").stat().st_size
    (ROOT / "site" / "orbit.json").write_text(
        json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
    )
    print(sat.epoch.utc_iso(), "distance", data["target"]["distance"], "sun", sun)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("ephemeris")
    main(parser.parse_args().ephemeris)
