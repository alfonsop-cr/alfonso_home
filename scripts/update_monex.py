#!/usr/bin/env python3
"""Fetch the official MONEX session from BCCR SDDE and write monex.json.

Cuadro 770 on gee.bccr.fi.cr (frmVerCatCuadro.aspx?CodCuadro=770) returns
HTTP 503, and the same host's indicator web service is down with it. SDDE,
the public system update_bac.py already uses, publishes the same session:

  Resumen de negociación en MONEX
  idGrupoVariable 219, estructura temática 920
  https://sdd.bccr.fi.cr/es/IndicadoresEconomicos/Inicio/Contenedor/920

A short-lived CSRF from the sitio externo is enough. There is no BCCR
subscription token. Indicador 3439 is "Promedio ponderado"; mínimo and
máximo are the siblings in that block (not the monto rows, which reuse
the same labels). A zero means that column has no print yet — weekend,
holiday, or not published — so the file keeps the latest non-zero session.
"""
from __future__ import annotations

import json
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

OUT = Path("monex.json")
CR = ZoneInfo("America/Costa_Rica")

# Public identifiers from the SDDE buscador. The API rejects more than 5 columns.
GRUPO_RESUMEN = 219
SERIES_TO_SHOW = 5
LOOKBACK_DAYS = 21
ATTEMPTS = 4
BACKOFF_SECONDS = (1, 2, 4)

SDDE_ORIGIN = "https://sdd.bccr.fi.cr"
PAGE_URL = (
    "https://sdd.bccr.fi.cr/es/IndicadoresEconomicos/Inicio/Contenedor/920"
)
SDDE_CSRF = (
    "https://apim.bccr.fi.cr/SDDE/api/"
    "Bccr.GE.SDDE.IndicadoresSitioExterno.ServiciosUsuario.API/Token/GenereCSRF"
)
SDDE_CUADRO = (
    "https://apim.bccr.fi.cr/SDDE/api/"
    "Bccr.GE.SDDE.IndicadoresSitioExterno.GrupoVariables.API/"
    "CuadroGrupoVariables/ObtenerDatosCuadro"
)
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)
FUENTE = "BCCR / MONEX"

MONTHS = {
    "ene": 1, "feb": 2, "mar": 3, "abr": 4, "may": 5, "jun": 6,
    "jul": 7, "ago": 8, "set": 9, "sep": 9, "oct": 10, "nov": 11, "dic": 12,
}
MESES = "ene feb mar abr may jun jul ago set oct nov dic".split()
SSL_CTX = ssl.create_default_context()


class SourceError(RuntimeError):
    pass


class RetryableError(SourceError):
    """5xx or a timeout. Worth another attempt."""


def browser_headers(token: str | None = None) -> dict[str, str]:
    headers = {
        "User-Agent": BROWSER_UA,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "es-CR,es;q=0.9,en;q=0.8",
        "Origin": SDDE_ORIGIN,
        "Referer": PAGE_URL,
    }
    if token:
        headers["Token_CSRF"] = token
    return headers


def request(url: str, headers: dict[str, str], timeout: int) -> tuple[int, bytes]:
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        body = e.read() if e.fp else b""
        return e.code, body
    except urllib.error.URLError as e:
        raise RetryableError(f"URLError {e.reason}") from e
    except TimeoutError as e:
        raise RetryableError(f"timeout {url}") from e


def status_error(status: int, url: str, body: bytes) -> SourceError:
    snippet = body[:180]
    message = f"HTTP {status} {url} {snippet!r}"
    if status >= 500:
        return RetryableError(message)
    return SourceError(message)


def normalize(text: str) -> str:
    folded = (
        text.strip()
        .lower()
        .replace("á", "a")
        .replace("é", "e")
        .replace("í", "i")
        .replace("ó", "o")
        .replace("ú", "u")
    )
    return re.sub(r"\s+", " ", folded)


def parse_cr_number(text: str) -> float | None:
    t = text.strip().replace("\xa0", "").replace(" ", "")
    if not t or t in (".", "-", ","):
        return None
    t = t.replace(".", "").replace(",", ".")
    try:
        return float(t)
    except ValueError:
        return None


def cell_number(value) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, dict):
        raw = value.get("valorEspanol")
        if raw is None:
            raw = value.get("valor")
        return cell_number(raw)
    return parse_cr_number(str(value))


def parse_date(text: str) -> tuple[str, str] | None:
    m = re.search(r"(\d{1,2})\s+([A-Za-záéíóú]+)\s+(\d{4})", text, re.I)
    if not m:
        return None
    day = int(m.group(1))
    mon = MONTHS.get(m.group(2).lower()[:3])
    year = int(m.group(3))
    if not mon:
        return None
    iso = f"{year:04d}-{mon:02d}-{day:02d}"
    return iso, f"{day} {MESES[mon - 1]} {year}"


def sibling_groups(nodes: list) -> list[list[dict]]:
    groups: list[list[dict]] = []

    def walk(items: list) -> None:
        leaves: list[dict] = []
        for node in items:
            if not isinstance(node, dict):
                continue
            children = node.get("indicadores") or []
            if children:
                walk(children)
            else:
                leaves.append(node)
        if leaves:
            groups.append(leaves)

    walk(nodes)
    return groups


def series_at(node: dict, field: str) -> float | None:
    series = node.get("series") or {}
    if not isinstance(series, dict) or field not in series:
        return None
    return cell_number(series[field])


def usable_rate(value: float | None) -> float | None:
    if value is None or value == 0:
        return None
    if not 200 <= value <= 1000:
        return None
    return value


def parse_cuadro(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise SourceError("el cuadro SDDE no devolvió un objeto")
    columns: list[tuple[str, str, str]] = []
    for column in payload.get("columnas") or []:
        if not isinstance(column, dict):
            continue
        field = str(column.get("field") or "")
        parsed = parse_date(str(column.get("tituloEspanol") or ""))
        if field and parsed:
            columns.append((field, parsed[0], parsed[1]))
    if not columns:
        raise SourceError("el cuadro SDDE no trae columnas de fecha")

    ponderado_group = None
    for leaves in sibling_groups(payload.get("indicadoresRaiz") or []):
        for leaf in leaves:
            if normalize(str(leaf.get("nombreEspanol") or "")) == "promedio ponderado":
                ponderado_group = leaves
                break
        if ponderado_group:
            break
    if not ponderado_group:
        raise SourceError("no encontré el promedio ponderado de MONEX")

    def named(label: str) -> dict | None:
        for leaf in ponderado_group:
            if normalize(str(leaf.get("nombreEspanol") or "")) == label:
                return leaf
        return None

    promedio_row = named("promedio ponderado")
    minimo_row = named("minimo")
    maximo_row = named("maximo")
    if promedio_row is None or minimo_row is None or maximo_row is None:
        raise SourceError("el bloque de tipo de cambio no trae mínimo, máximo y promedio")

    chosen = None
    for field, fecha, fecha_texto in reversed(columns):
        promedio = usable_rate(series_at(promedio_row, field))
        minimo = usable_rate(series_at(minimo_row, field))
        maximo = usable_rate(series_at(maximo_row, field))
        if promedio is None or minimo is None or maximo is None:
            continue
        if not minimo <= promedio <= maximo:
            continue
        chosen = (fecha, fecha_texto, promedio, minimo, maximo)
        break
    if chosen is None:
        raise SourceError("no hay una sesión MONEX con promedio, mínimo y máximo")

    fecha, fecha_texto, promedio, minimo, maximo = chosen
    return {
        "fecha": fecha,
        "fechaTexto": fecha_texto,
        "promedioPonderado": round(promedio, 2),
        "minimo": round(minimo, 2),
        "maximo": round(maximo, 2),
        "fuente": FUENTE,
        "fuenteUrl": PAGE_URL,
        "actualizado": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def cuadro_url(today) -> str:
    start = today - timedelta(days=LOOKBACK_DAYS)
    query = urllib.parse.urlencode(
        {
            "IdGrupoVariable": GRUPO_RESUMEN,
            "FechaInicio": start.strftime("%Y-%m-%dT00:00:00"),
            "FechaFin": today.strftime("%Y-%m-%dT00:00:00"),
            "CantidadSeriesAMostrar": SERIES_TO_SHOW,
        }
    )
    return f"{SDDE_CUADRO}?{query}"


def download_cuadro() -> dict:
    status, body = request(SDDE_CSRF, browser_headers(), timeout=30)
    if status != 200:
        raise status_error(status, SDDE_CSRF, body)
    token = body.decode("utf-8", errors="replace").strip().strip('"')
    if len(token) < 20:
        raise SourceError("CSRF de SDDE vacío")
    url = cuadro_url(datetime.now(CR).date())
    status, body = request(url, browser_headers(token), timeout=45)
    if status != 200:
        raise status_error(status, SDDE_CUADRO, body)
    try:
        payload = json.loads(body.decode("utf-8", errors="replace"))
    except json.JSONDecodeError as e:
        raise SourceError(f"cuadro SDDE no devolvió JSON: {e}") from e
    return payload


def fetch_latest(sleep=None) -> dict:
    pause = time.sleep if sleep is None else sleep
    last: Exception | None = None
    for attempt in range(ATTEMPTS):
        try:
            return parse_cuadro(download_cuadro())
        except RetryableError as exc:
            last = exc
            if attempt + 1 >= ATTEMPTS:
                break
            delay = BACKOFF_SECONDS[min(attempt, len(BACKOFF_SECONDS) - 1)]
            print(f"reintento MONEX {attempt + 1} en {delay}s: {exc}", flush=True)
            pause(delay)
    raise SystemExit(f"No pude leer MONEX en SDDE tras {ATTEMPTS} intentos: {last}")


def main(out: Path | None = None) -> None:
    destination = OUT if out is None else out
    try:
        data = fetch_latest()
    except SourceError as exc:
        raise SystemExit(f"No pude leer MONEX: {exc}") from exc
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    destination.write_text(text, encoding="utf-8")
    print(text, end="")


if __name__ == "__main__":
    main()
