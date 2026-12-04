"""HTTP-клиент приложения курьера «Своё»."""

from __future__ import annotations

from pymobile import HttpClient

try:  # имя исключения в разных версиях фреймворка
    from pymobile import NetworkError
except ImportError:  # pragma: no cover
    NetworkError = OSError


class ApiError(Exception):
    """Ответ сервера с кодом 4xx/5xx."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


class Api:
    """Тонкая обёртка над HttpClient: только нужные курьеру вызовы."""

    def __init__(self, server: str, token: str = "") -> None:
        self.server = (server or "").rstrip("/")
        self.token = token

    def _client(self) -> HttpClient:
        headers = {"Accept": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return HttpClient(base_url=self.server, timeout=6, headers=headers)

    def _request(self, method: str, path: str, payload: dict | None = None) -> dict:
        client = self._client()
        try:
            if method == "GET":
                response = client.get(path)
            else:
                response = client.post(path, json=payload or {})
        finally:
            client.close()

        if not response.ok:
            message = "Ошибка сервера"
            try:
                data = response.json()
                if isinstance(data, dict) and data.get("error"):
                    message = str(data["error"])
            except Exception:  # noqa: BLE001 — тело может быть не JSON
                pass
            raise ApiError(response.status, message)

        return response.json()

    # --- вызовы -------------------------------------------------------

    def login(self, phone: str, pin: str) -> dict:
        data = self._request("POST", "/api/courier/login", {"phone": phone, "pin": pin})
        self.token = data.get("token", "")
        return data

    def route(self) -> dict:
        return self._request("GET", "/api/courier/route")

    def deliver(self, stop_id: int, at: str) -> dict:
        return self._request(
            "POST", f"/api/courier/stops/{stop_id}/deliver", {"done_at": at}
        )

    def report(self, stop_id: int, payload: dict) -> dict:
        return self._request("POST", f"/api/courier/stops/{stop_id}/report", payload)

    def logout(self) -> dict:
        return self._request("POST", "/api/courier/logout")
