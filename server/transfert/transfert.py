#!/usr/bin/env python3
"""
Transfert de fichiers Attenna.net : un code à 4 chiffres, 30 minutes de validité.

Service HTTP minimal (bibliothèque standard uniquement) placé derrière nginx :

  POST /api/transfert/reserve            {"code": "1234"}  -> {"token", "expires"}
  PUT  /api/transfert/upload?token=…&name=…   corps brut du fichier (flux)
  GET  /api/transfert/<code>             liste des fichiers d'un code
  GET  /api/transfert/<code>/<id>        téléchargement (servi par nginx, sendfile)

Vitesse :
  - l'envoi arrive en flux depuis nginx (proxy_request_buffering off) et part
    directement sur le disque par blocs de 4 Mio ;
  - le téléchargement n'est pas servi par Python : on rend un en-tête
    X-Accel-Redirect et nginx envoie le fichier avec sendfile.

Sécurité :
  - les codes expirent 30 min après le dernier fichier reçu, puis tout est effacé ;
  - les essais de code infructueux sont limités par IP (anti force brute) ;
  - taille par fichier, par code et espace disque global plafonnés ;
  - accès réservé aux IP françaises (plages déclarées FR au RIPE, rafraîchies
    chaque jour), plus le réseau local et Tailscale.
"""

from __future__ import annotations

import bisect
import ipaddress
import json
import os
import re
import secrets
import shutil
import threading
import time
import unicodedata
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlsplit
from urllib.request import Request, urlopen

# --- Réglages (surchargeables par variables d'environnement) -----------------

HOST = os.environ.get("TRANSFERT_HOST", "127.0.0.1")
PORT = int(os.environ.get("TRANSFERT_PORT", "8765"))
STORAGE = os.environ.get("TRANSFERT_STORAGE", "/var/lib/attenna-transfert")
# Préfixe de la location nginx "internal" qui sert STORAGE.
ACCEL_PREFIX = os.environ.get("TRANSFERT_ACCEL_PREFIX", "/_transfert_files/")
# TRANSFERT_DIRECT=1 : sert les fichiers sans nginx (développement local uniquement).
DIRECT = os.environ.get("TRANSFERT_DIRECT") == "1"

TTL_SECONDS = int(os.environ.get("TRANSFERT_TTL", str(30 * 60)))
GiB = 1024 ** 3
MAX_FILE_BYTES = int(float(os.environ.get("TRANSFERT_MAX_FILE_GB", "20")) * GiB)
MAX_CODE_BYTES = int(float(os.environ.get("TRANSFERT_MAX_CODE_GB", "20")) * GiB)
MAX_TOTAL_BYTES = int(float(os.environ.get("TRANSFERT_MAX_TOTAL_GB", "40")) * GiB)
KEEP_FREE_BYTES = int(float(os.environ.get("TRANSFERT_KEEP_FREE_GB", "2")) * GiB)
MAX_FILES_PER_CODE = 50

# Force brute : au plus N codes inexistants tentés par IP sur la fenêtre.
FAIL_LIMIT = int(os.environ.get("TRANSFERT_FAIL_LIMIT", "15"))
FAIL_WINDOW = 10 * 60
# Réservations de code par IP sur la fenêtre (évite de bloquer tous les codes).
RESERVE_LIMIT = int(os.environ.get("TRANSFERT_RESERVE_LIMIT", "20"))
RESERVE_WINDOW = 10 * 60

# Une réservation sans aucun fichier reçu est libérée vite.
EMPTY_RESERVATION_TTL = 5 * 60
CHUNK = 4 * 1024 * 1024
CODE_RE = re.compile(r"^\d{4}$")

# Filtrage géographique : seules les IP de ces pays passent (vide = désactivé).
GEO_COUNTRIES = [c.strip().upper() for c in os.environ.get("TRANSFERT_COUNTRIES", "FR").split(",") if c.strip()]
GEO_CACHE = os.environ.get("TRANSFERT_GEO_CACHE", "/var/cache/attenna-transfert/geo.json")
GEO_REFRESH = 24 * 3600
GEO_URL = "https://stat.ripe.net/data/country-resource-list/data.json?resource={}&v4_format=prefix"
# Toujours autorisés : boucle locale, LAN, Tailscale (CGNAT 100.64/10), IPv6 locales.
ALWAYS_ALLOWED = [ipaddress.ip_network(n) for n in (
    "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
    "::1/128", "fc00::/7", "fe80::/10",
)]

# --- Filtrage par pays ---------------------------------------------------------


class GeoFilter:
    """Plages d'adresses par pays, recherche par dichotomie."""

    def __init__(self) -> None:
        self.ranges: dict[int, tuple[list[int], list[int]]] = {4: ([], []), 6: ([], [])}
        self.loaded_at = 0.0

    @property
    def enabled(self) -> bool:
        return bool(GEO_COUNTRIES)

    def _build(self, prefixes: list[str]) -> None:
        spans: dict[int, list[tuple[int, int]]] = {4: [], 6: []}
        for prefix in prefixes:
            try:
                net = ipaddress.ip_network(prefix, strict=False)
            except ValueError:
                continue
            spans[net.version].append((int(net.network_address), int(net.broadcast_address)))
        ranges = {}
        for version, items in spans.items():
            items.sort()
            starts: list[int] = []
            ends: list[int] = []
            for start, end in items:
                if starts and start <= ends[-1] + 1:
                    ends[-1] = max(ends[-1], end)
                else:
                    starts.append(start)
                    ends.append(end)
            ranges[version] = (starts, ends)
        self.ranges = ranges

    def _fetch(self) -> list[str]:
        prefixes: list[str] = []
        for country in GEO_COUNTRIES:
            request = Request(GEO_URL.format(country), headers={"User-Agent": "attenna-transfert"})
            with urlopen(request, timeout=30) as response:
                data = json.load(response)["data"]["resources"]
            prefixes += data.get("ipv4", []) + data.get("ipv6", [])
        if len(prefixes) < 100:
            raise ValueError("liste de plages anormalement courte")
        return prefixes

    def load(self, network: bool = True) -> None:
        """Cache disque d'abord, puis mise à jour réseau si le cache a plus d'un jour."""
        if not self.enabled:
            return
        try:
            with open(GEO_CACHE) as cache:
                cached = json.load(cache)
            if cached.get("countries") == GEO_COUNTRIES:
                self._build(cached["prefixes"])
                self.loaded_at = cached["at"]
        except (OSError, ValueError, KeyError):
            pass
        if not network or time.time() - self.loaded_at < GEO_REFRESH:
            return
        try:
            prefixes = self._fetch()
        except Exception as error:  # réseau, JSON, RIPE indisponible : on garde l'ancien
            print(f"geo: mise à jour impossible ({error})", flush=True)
            return
        self._build(prefixes)
        self.loaded_at = time.time()
        try:
            os.makedirs(os.path.dirname(GEO_CACHE), exist_ok=True)
            with open(GEO_CACHE + ".tmp", "w") as cache:
                json.dump({"countries": GEO_COUNTRIES, "at": self.loaded_at, "prefixes": prefixes}, cache)
            os.replace(GEO_CACHE + ".tmp", GEO_CACHE)
        except OSError as error:
            print(f"geo: cache non écrit ({error})", flush=True)
        print(f"geo: {len(prefixes)} plages {','.join(GEO_COUNTRIES)} chargées", flush=True)

    def allowed(self, ip: str) -> bool:
        if not self.enabled:
            return True
        try:
            address = ipaddress.ip_address(ip)
        except ValueError:
            return False
        if address.version == 6 and address.ipv4_mapped:
            address = address.ipv4_mapped
        if any(address in net for net in ALWAYS_ALLOWED):
            return True
        starts, ends = self.ranges[address.version]
        if not starts:
            # Liste jamais chargée : on refuse plutôt que d'ouvrir à tout le monde.
            return False
        value = int(address)
        index = bisect.bisect_right(starts, value) - 1
        return index >= 0 and value <= ends[index]


geo = GeoFilter()


def geo_refresher() -> None:
    while True:
        geo.load()
        time.sleep(3600)


# --- État en mémoire --------------------------------------------------------


class Drop:
    """Un code et ses fichiers."""

    def __init__(self, code: str, token: str) -> None:
        self.code = code
        self.token = token
        self.created = time.time()
        self.expires = self.created + EMPTY_RESERVATION_TTL
        self.files: list[dict] = []  # {"id", "name", "size", "type"}
        self.active_uploads = 0
        self.bytes = 0
        self.next_id = 1

    @property
    def directory(self) -> str:
        return os.path.join(STORAGE, self.code)

    def public(self) -> dict:
        return {
            "code": self.code,
            "expires": int(self.expires * 1000),
            "now": int(time.time() * 1000),
            "uploading": self.active_uploads > 0,
            "files": [
                {"id": f["id"], "name": f["name"], "size": f["size"]}
                for f in self.files
            ],
        }


lock = threading.Lock()
drops: dict[str, Drop] = {}
by_token: dict[str, Drop] = {}
failures: dict[str, list[float]] = {}
reservations: dict[str, list[float]] = {}


def _prune(hits: list[float], window: float) -> list[float]:
    limit = time.time() - window
    return [t for t in hits if t > limit]


def too_many(table: dict[str, list[float]], ip: str, limit: int, window: float) -> bool:
    hits = _prune(table.get(ip, []), window)
    table[ip] = hits
    return len(hits) >= limit


def record(table: dict[str, list[float]], ip: str) -> None:
    table.setdefault(ip, []).append(time.time())


def total_bytes() -> int:
    return sum(d.bytes for d in drops.values())


def remove_drop(drop: Drop) -> None:
    drops.pop(drop.code, None)
    by_token.pop(drop.token, None)
    shutil.rmtree(drop.directory, ignore_errors=True)


def live_drop(code: str) -> Drop | None:
    drop = drops.get(code)
    if drop and drop.expires <= time.time() and drop.active_uploads == 0:
        remove_drop(drop)
        return None
    return drop


def janitor() -> None:
    """Efface les codes expirés et les compteurs anti-abus périmés."""
    while True:
        time.sleep(20)
        with lock:
            now = time.time()
            for drop in list(drops.values()):
                if drop.expires <= now and drop.active_uploads == 0:
                    remove_drop(drop)
            for table, window in ((failures, FAIL_WINDOW), (reservations, RESERVE_WINDOW)):
                for ip in list(table):
                    if not _prune(table[ip], window):
                        del table[ip]


def clean_name(raw: str) -> str:
    name = unicodedata.normalize("NFC", raw or "").replace("\\", "/").split("/")[-1]
    name = "".join(c for c in name if c.isprintable()).strip().strip(".")
    return (name or "fichier")[:200]


# --- HTTP -------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    server_version = "attenna-transfert"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    # Journal compact, sans query string (le jeton d'envoi y passe).
    def log_message(self, fmt: str, *args) -> None:
        path = urlsplit(self.path).path
        print(f"{self.client_ip()} {self.command} {path} {args[1] if len(args) > 1 else ''}", flush=True)

    def client_ip(self) -> str:
        return self.headers.get("X-Real-IP") or self.client_address[0]

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True  # le client a coupé (envoi annulé)

    def error(self, status: int, message: str) -> None:
        self.send_json(status, {"error": message})

    def geo_blocked(self) -> bool:
        """Répond 403 et renvoie True si l'IP n'est pas autorisée."""
        if geo.allowed(self.client_ip()):
            return False
        self.close_connection = True
        self.error(403, "Pathfile n'est accessible que depuis la France.")
        return True

    def route(self) -> tuple[list[str], dict[str, list[str]]]:
        parts = urlsplit(self.path)
        segments = [s for s in parts.path.split("/") if s]
        # Accepte /api/transfert/... (via nginx) comme /... (en direct).
        if segments[:2] == ["api", "transfert"]:
            segments = segments[2:]
        return segments, parse_qs(parts.query)

    # -- POST /reserve -------------------------------------------------------
    def do_POST(self) -> None:
        segments, _ = self.route()
        if self.geo_blocked():
            return
        if segments != ["reserve"]:
            return self.error(404, "Introuvable.")
        try:
            length = int(self.headers.get("Content-Length") or 0)
            data = json.loads(self.rfile.read(min(length, 1024)) or b"{}")
            code = str(data.get("code", "")).strip()
        except (ValueError, json.JSONDecodeError):
            return self.error(400, "Requête invalide.")

        ip = self.client_ip()
        with lock:
            if too_many(reservations, ip, RESERVE_LIMIT, RESERVE_WINDOW):
                return self.error(429, "Trop d'envois récents, réessayez dans quelques minutes.")
            if code == "":
                free = [f"{n:04d}" for n in range(10000) if f"{n:04d}" not in drops]
                if not free:
                    return self.error(503, "Aucun code libre pour le moment.")
                code = secrets.choice(free)
            if not CODE_RE.match(code):
                return self.error(400, "Le code doit faire exactement 4 chiffres.")
            if live_drop(code):
                return self.error(409, "Ce code est déjà utilisé. Choisissez-en un autre.")
            record(reservations, ip)
            drop = Drop(code, secrets.token_urlsafe(24))
            os.makedirs(drop.directory, mode=0o750, exist_ok=True)
            drops[code] = drop
            by_token[drop.token] = drop
            return self.send_json(201, {"code": code, "token": drop.token, "expires": int(drop.expires * 1000)})

    # -- PUT /upload ---------------------------------------------------------
    def do_PUT(self) -> None:
        segments, query = self.route()
        if self.geo_blocked():
            return
        if segments != ["upload"]:
            return self.error(404, "Introuvable.")
        token = (query.get("token") or [""])[0]
        name = clean_name((query.get("name") or [""])[0])
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.error(411, "Taille du fichier manquante.")
        if length < 0:
            return self.error(400, "Taille invalide.")

        with lock:
            drop = by_token.get(token)
            if not drop or live_drop(drop.code) is not drop:
                return self.error(403, "Envoi expiré ou invalide.")
            if len(drop.files) >= MAX_FILES_PER_CODE:
                return self.error(413, f"{MAX_FILES_PER_CODE} fichiers au maximum par code.")
            if length > MAX_FILE_BYTES:
                return self.error(413, f"Fichier trop gros (max {MAX_FILE_BYTES // GiB} Go).")
            if drop.bytes + length > MAX_CODE_BYTES:
                return self.error(413, f"Total trop gros pour un code (max {MAX_CODE_BYTES // GiB} Go).")
            if total_bytes() + length > MAX_TOTAL_BYTES or shutil.disk_usage(STORAGE).free - length < KEEP_FREE_BYTES:
                return self.error(507, "Le serveur manque de place, réessayez plus tard.")
            file_id = str(drop.next_id)
            drop.next_id += 1
            drop.active_uploads += 1
            drop.bytes += length  # réserve la place pendant l'envoi

        path = os.path.join(drop.directory, file_id)
        ok = False
        try:
            remaining = length
            buf = bytearray(min(CHUNK, max(length, 1)))
            view = memoryview(buf)
            with open(path, "wb", buffering=0) as out:
                while remaining > 0:
                    n = self.rfile.readinto(view[: min(len(buf), remaining)])
                    if not n:
                        break
                    out.write(view[:n])
                    remaining -= n
            ok = remaining == 0
        except OSError:
            ok = False
        finally:
            with lock:
                drop.active_uploads -= 1
                if ok and drops.get(drop.code) is drop:
                    drop.files.append({"id": file_id, "name": name, "size": length})
                    drop.files.sort(key=lambda f: int(f["id"]))
                    drop.expires = time.time() + TTL_SECONDS
                else:
                    drop.bytes -= length
                    try:
                        os.remove(path)
                    except OSError:
                        pass
        if not ok:
            self.close_connection = True
            return self.error(400, "Envoi interrompu.")
        with lock:
            return self.send_json(201, {"id": file_id, **drop.public()})

    # -- GET /<code> et /<code>/<id> -----------------------------------------
    def do_GET(self) -> None:
        segments, query = self.route()
        if segments == ["health"]:
            return self.send_json(200, {"ok": True})
        if segments == ["access"]:
            return self.send_json(200, {"allowed": geo.allowed(self.client_ip())})
        if self.geo_blocked():
            return
        if not segments or not CODE_RE.match(segments[0]) or len(segments) > 2:
            return self.error(404, "Introuvable.")

        ip = self.client_ip()
        code = segments[0]
        with lock:
            if too_many(failures, ip, FAIL_LIMIT, FAIL_WINDOW):
                return self.error(429, "Trop d'essais. Patientez quelques minutes.")
            drop = live_drop(code)
            if not drop or (not drop.files and not drop.active_uploads):
                record(failures, ip)
                return self.error(404, "Aucun fichier pour ce code (ou code expiré).")
            if len(segments) == 1:
                return self.send_json(200, drop.public())
            entry = next((f for f in drop.files if f["id"] == segments[1]), None)
            if not entry:
                return self.error(404, "Fichier introuvable.")

        filename = entry["name"]
        ascii_name = filename.encode("ascii", "replace").decode().replace('"', "'").replace("?", "_")
        inline = (query.get("inline") or ["0"])[0] == "1"
        path = os.path.join(drop.directory, entry["id"])
        self.send_response(200)
        if not DIRECT:
            self.send_header("X-Accel-Redirect", f"{ACCEL_PREFIX}{code}/{entry['id']}")
        self.send_header(
            "Content-Disposition",
            f"{'inline' if inline else 'attachment'}; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}",
        )
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(entry["size"] if DIRECT else 0))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if DIRECT:
            # Développement local sans nginx : Python sert le fichier lui-même.
            with open(path, "rb") as source:
                shutil.copyfileobj(source, self.wfile, CHUNK)


def main() -> None:
    os.makedirs(STORAGE, mode=0o750, exist_ok=True)
    # Au démarrage, l'état en mémoire est vide : on purge les restes d'un arrêt.
    for entry in os.listdir(STORAGE):
        shutil.rmtree(os.path.join(STORAGE, entry), ignore_errors=True)
    threading.Thread(target=janitor, daemon=True).start()
    geo.load(network=False)  # démarrage immédiat sur le cache, réseau en arrière-plan
    print(f"geo: {sum(len(r[0]) for r in geo.ranges.values())} plages en mémoire au démarrage", flush=True)
    threading.Thread(target=geo_refresher, daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"attenna-transfert sur {HOST}:{PORT}, stockage {STORAGE}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
