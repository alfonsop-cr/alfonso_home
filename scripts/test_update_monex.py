#!/usr/bin/env python3
"""Offline tests for the SDDE MONEX reader and the workflow gate."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import fx_job_result  # noqa: E402
import update_monex  # noqa: E402


def leaf(name: str, indicator_id: int, values: list[tuple[str, str]]) -> dict:
    return {
        "idIndicador": indicator_id,
        "nombreEspanol": name,
        "indicadores": [],
        "series": {field: value for field, value in values},
    }


def group(name: str, children: list[dict]) -> dict:
    return {
        "idIndicador": 0,
        "nombreEspanol": name,
        "indicadores": children,
        "series": {},
    }


def cuadro(columns: list[tuple[str, str]], tipo_cambio: list[dict], extra: list[dict] | None = None) -> dict:
    indicadores = [group("TIPO DE CAMBIO NEGOCIADO (colones por US$)", tipo_cambio)]
    if extra:
        indicadores.append(group("MONTO NEGOCIADO (US$)", extra))
    return {
        "columnas": [{"field": "nombre", "tituloEspanol": "Indicadores"}]
        + [{"field": field, "tituloEspanol": title} for field, title in columns],
        "indicadoresRaiz": indicadores,
    }


COLUMNS = [
    ("serie1", "27 nov 2026"),
    ("serie2", "30 nov 2026"),
    ("serie3", "01 dic 2026"),
]


def tipo_cambio(last: str = "0,00", minimo: str = "0,00", maximo: str = "0,00") -> list[dict]:
    return [
        leaf("Mínimo", 3436, [("serie1", "443,20"), ("serie2", "443,00"), ("serie3", minimo)]),
        leaf("Máximo", 3437, [("serie1", "443,99"), ("serie2", "445,40"), ("serie3", maximo)]),
        leaf(
            "Promedio ponderado",
            3439,
            [("serie1", "443,41"), ("serie2", "443,34"), ("serie3", last)],
        ),
        leaf(
            "Promedio ponderado sesión anterior",
            3440,
            [("serie1", "443,79"), ("serie2", "443,41"), ("serie3", "443,34")],
        ),
    ]


def sample_cuadro(last: str = "0,00") -> dict:
    return cuadro(
        COLUMNS,
        tipo_cambio(last),
        extra=[
            leaf(
                "Mínimo",
                3449,
                [("serie1", "1,00"), ("serie2", "9999999,00"), ("serie3", "8,00")],
            )
        ],
    )


TOKEN = b'"csrf-token-value-long-enough"'


class ParseCuadroTest(unittest.TestCase):
    def test_latest_nonzero_session_ignores_monto_minimo(self):
        data = update_monex.parse_cuadro(sample_cuadro())
        self.assertEqual(data["fecha"], "2026-11-30")
        self.assertEqual(data["fechaTexto"], "30 nov 2026")
        self.assertEqual(data["promedioPonderado"], 443.34)
        self.assertEqual(data["minimo"], 443.0)
        self.assertEqual(data["maximo"], 445.4)
        self.assertEqual(data["fuente"], "BCCR / MONEX")
        self.assertEqual(data["fuenteUrl"], update_monex.PAGE_URL)
        self.assertNotIn("9999999", json.dumps(data))

    def test_latest_column_wins_when_the_session_is_published(self):
        payload = sample_cuadro()
        rows = payload["indicadoresRaiz"][0]["indicadores"]
        rows[0]["series"]["serie3"] = "443,50"
        rows[1]["series"]["serie3"] = "445,00"
        rows[2]["series"]["serie3"] = "444,10"
        data = update_monex.parse_cuadro(payload)
        self.assertEqual(data["fecha"], "2026-12-01")
        self.assertEqual(data["promedioPonderado"], 444.1)
        self.assertEqual(data["minimo"], 443.5)
        self.assertEqual(data["maximo"], 445.0)

    def test_all_zero_sessions_are_not_a_rate(self):
        payload = sample_cuadro()
        for row in payload["indicadoresRaiz"][0]["indicadores"]:
            for field in row["series"]:
                row["series"][field] = "0,00"
        with self.assertRaises(update_monex.SourceError):
            update_monex.parse_cuadro(payload)


class RetryTest(unittest.TestCase):
    def test_timeout_is_retryable(self):
        with patch.object(update_monex.urllib.request, "urlopen", side_effect=TimeoutError("slow")):
            with self.assertRaises(update_monex.RetryableError):
                update_monex.request("https://example.test/monex", {}, 1)
    def test_retries_5xx_then_parses(self):
        body = json.dumps(sample_cuadro()).encode()
        responses = [
            (503, b"down"),
            (200, TOKEN),
            (503, b"still down"),
            (200, TOKEN),
            (200, body),
        ]
        slept: list[float] = []

        def fake_request(url, headers, timeout):
            if not responses:
                self.fail(f"unexpected request {url}")
            return responses.pop(0)

        with patch.object(update_monex, "request", side_effect=fake_request):
            data = update_monex.fetch_latest(sleep=slept.append)
        self.assertEqual(data["fecha"], "2026-11-30")
        self.assertEqual(data["promedioPonderado"], 443.34)
        self.assertEqual(slept, [1, 2])
        self.assertEqual(responses, [])

    def test_client_error_is_not_retried(self):
        calls = {"n": 0}

        def fake_request(url, headers, timeout):
            calls["n"] += 1
            if calls["n"] == 1:
                return (200, TOKEN)
            return (400, b"bad request")

        with patch.object(update_monex, "request", side_effect=fake_request):
            with self.assertRaises(update_monex.SourceError):
                update_monex.fetch_latest(sleep=lambda _seconds: self.fail("slept"))
        self.assertEqual(calls["n"], 2)


class JobGateTest(unittest.TestCase):
    def test_monex_fail_bac_ok_is_green_and_keeps_monex_json(self):
        original = '{"fecha": "2026-11-12", "promedioPonderado": 446.82}\n'
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "monex.json"
            path.write_text(original, encoding="utf-8")
            with patch.object(update_monex, "request", return_value=(503, b"unavailable")), \
                    patch.object(update_monex.time, "sleep"):
                with self.assertRaises(SystemExit) as raised:
                    update_monex.main(path)
            self.assertNotEqual(raised.exception.code, 0)
            self.assertEqual(path.read_text(encoding="utf-8"), original)

        proc = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("fx_job_result.py")), "failure", "success"],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertIn("::warning::", proc.stdout)
        self.assertIn("monex.json", proc.stdout)
        self.assertNotIn("::error::", proc.stdout)

    def test_both_sources_fail_is_red(self):
        proc = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("fx_job_result.py")), "failure", "failure"],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("::error::", proc.stdout)
        self.assertNotIn("::warning::", proc.stdout)

    def test_decide_matches_the_cli(self):
        self.assertEqual(fx_job_result.decide("success", "success"), (0, []))
        code, lines = fx_job_result.decide("failure", "success")
        self.assertEqual(code, 0)
        self.assertTrue(lines and lines[0].startswith("::warning::"))


if __name__ == "__main__":
    unittest.main()
