"""Приложение курьера «Своё» — PyMobile.

Экраны: вход по телефону и PIN, маршрут, точка, причина «никого дома»,
фотоотчёт, смена. Работает офлайн: маршрут кешируется, действия уходят
в очередь и отправляются, когда появляется сеть.
"""

from __future__ import annotations

import base64
import uuid
from datetime import datetime
from pathlib import Path

from pymobile import (
    Align,
    App,
    Border,
    Button,
    ButtonVariant,
    Column,
    Divider,
    EdgeInsets,
    Image,
    Label,
    ListTile,
    ProgressBar,
    Row,
    ScrollView,
    Screen,
    Spacer,
    Style,
    TextInput,
    Theme,
    Widget,
)
from pymobile import NetworkError

from api import Api, ApiError

APP_DIR = Path(__file__).resolve().parent
DEFAULT_SERVER = "http://127.0.0.1:8099"

PAPER = "#EFF0E8"
SURFACE = "#FFFFFF"
INK = "#15181B"
INK2 = "#4A5052"
INK3 = "#7B8280"
LINE = "#D3D6C7"
GREEN = "#0E5C43"
GREEN_SOFT = "#DCEAE2"
AMBER = "#9A5B00"
AMBER_SOFT = "#F7E8CE"
RED = "#9B211A"
RED_SOFT = "#F5DCD8"

REASONS = [
    ("not_home", "Никого дома"),
    ("no_answer", "Не дозвонился"),
    ("refused", "Отказался от заказа"),
    ("wrong_address", "Неверный адрес"),
]
REASON_LABEL = dict(REASONS)

MONO = Style(font_size=11, color=INK3, letter_spacing=1.2, text_transform="uppercase")
MUTED = Style(font_size=14, color=INK2)
CARD = Style(
    background=SURFACE,
    border=Border(width=1, color=LINE),
    corner_radius=14,
    padding=EdgeInsets.all(14),
    width="match",
)


def money(value: int) -> str:
    return f"{int(value):,}".replace(",", " ") + " ₽"


def hhmm(iso: str) -> str:
    text = str(iso or "")
    if "T" in text and len(text) >= 16:
        return text[11:16]
    return ""


def now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%dT%H:%M:%S")


def mono(text: str, color: str = INK3) -> Label:
    return Label(str(text).upper(), style=Style(font_size=11, color=color, letter_spacing=1.2))


def chip(text: str, fg: str, bg: str) -> Label:
    return Label(
        text,
        style=Style(
            font_size=13,
            bold=True,
            color=fg,
            background=bg,
            padding=EdgeInsets.symmetric(horizontal=8, vertical=4),
            corner_radius=6,
        ),
    )


def card(*children: Widget, spacing: int = 8) -> Column:
    return Column(*children, spacing=spacing, style=CARD)


# ---------------------------------------------------------------------------
# состояние и синхронизация
# ---------------------------------------------------------------------------


class State:
    """Кеш маршрута и очередь неотправленных действий."""

    def __init__(self, app: App) -> None:
        self.app = app
        self.server = app.storage.get("server", default=DEFAULT_SERVER)
        self.token = app.storage.get("token", default="")
        self.courier = app.storage.get("courier", default=None)
        self.route = app.storage.get("route", default=None)
        self.queue = app.storage.get("queue", default=[]) or []
        self.online = True
        self.error = ""
        self.syncing = False
        self.last_sent = 0
        self.last_sync_at = ""

    def save(self) -> None:
        self.app.storage["server"] = self.server
        self.app.storage["token"] = self.token
        self.app.storage["courier"] = self.courier
        self.app.storage["route"] = self.route
        self.app.storage["queue"] = self.queue

    def stops(self) -> list[dict]:
        return list((self.route or {}).get("stops", []))

    def stop(self, stop_id: int) -> dict | None:
        for item in self.stops():
            if item.get("id") == stop_id:
                return item
        return None

    def next_stop(self) -> dict | None:
        for item in self.stops():
            if item.get("status") == "pending":
                return item
        return None

    def counts(self) -> dict:
        items = self.stops()
        done = [s for s in items if s.get("status") == "done"]
        failed = [s for s in items if s.get("outcome")]
        cash = sum(int(s.get("amount", 0)) for s in done if s.get("payment") == "cash")
        return {
            "total": len(items),
            "done": len(done),
            "failed": len(failed),
            "cash": cash,
        }

    def refresh_route(self) -> bool:
        try:
            self.route = Api(self.server, self.token).route()
            self.online = True
            self.error = ""
            self.last_sync_at = datetime.now().strftime("%H:%M")
            self.save()
            return True
        except NetworkError:
            self.online = False
            return False
        except ApiError as exc:
            self.online = True
            self.error = str(exc)
            return False

    def _apply_local(self, kind: str, payload: dict) -> None:
        item = self.stop(int(payload["stop_id"]))
        if item is None:
            return
        if kind == "deliver":
            item["status"] = "done"
            item["doneAt"] = payload.get("at", "")
            item["lateMin"] = 0
        else:
            item["status"] = "cancelled"
            item["outcome"] = payload.get("reason", "not_home")
        self.save()

    def _send(self, kind: str, payload: dict) -> bool:
        """True — ушло сразу, False — сохранено в очередь."""
        api = Api(self.server, self.token)
        try:
            if kind == "deliver":
                api.deliver(int(payload["stop_id"]), payload.get("at", now_iso()))
            else:
                api.report(int(payload["stop_id"]), payload)
            self.online = True
            self._apply_local(kind, payload)
            self.refresh_route()
            return True
        except NetworkError:
            self.online = False
            self.queue.append({"type": kind, "payload": payload})
            self._apply_local(kind, payload)
            return False
        except ApiError as exc:
            self.online = True
            if exc.status == 409:
                self._apply_local(kind, payload)
                return True
            self.error = str(exc)
            return True

    def deliver(self, stop_id: int) -> bool:
        payload = {"stop_id": stop_id, "at": now_iso(), "client_uuid": uuid.uuid4().hex}
        return self._send("deliver", payload)

    def report(self, stop_id: int, reason: str, comment: str, photo_b64: str) -> bool:
        payload = {
            "stop_id": stop_id,
            "reason": reason,
            "comment": comment,
            "photo": photo_b64,
            "client_uuid": uuid.uuid4().hex,
        }
        return self._send("report", payload)

    def flush(self) -> int:
        if not self.queue:
            return 0
        api = Api(self.server, self.token)
        sent = 0
        for item in list(self.queue):
            payload = item["payload"]
            try:
                if item["type"] == "deliver":
                    api.deliver(int(payload["stop_id"]), payload.get("at", now_iso()))
                else:
                    api.report(int(payload["stop_id"]), payload)
                self.queue.remove(item)
                sent += 1
            except NetworkError:
                self.online = False
                break
            except ApiError:
                self.queue.remove(item)
                sent += 1
        self.save()
        if sent:
            self.refresh_route()
        return sent


STATE: State


# ---------------------------------------------------------------------------
# экраны
# ---------------------------------------------------------------------------


class LoginScreen(Screen):
    title = "Вход в аккаунт"

    def __init__(self) -> None:
        super().__init__()
        self.error = ""

    def build(self) -> Widget:
        self.phone = TextInput(
            placeholder="+7 916 000-00-00",
            value=(STATE.courier or {}).get("phone", ""),
        )
        self.pin = TextInput(placeholder="PIN", password=True, max_length=6)
        self.server = TextInput(placeholder=DEFAULT_SERVER, value=STATE.server)
        self.error_label = Label(self.error, style=Style(font_size=14, color=RED))

        return ScrollView(
            Column(
                Spacer(48),
                Label("Своё", style=Style(font_size=34, bold=True, color=GREEN)),
                Label("Вход в аккаунт курьера", style=Style(font_size=16, color=INK2)),
                Spacer(28),
                card(
                    mono("Телефон"),
                    self.phone,
                    mono("PIN"),
                    self.pin,
                    mono("Сервер"),
                    self.server,
                    self.error_label,
                    Button(
                        "Войти",
                        variant=ButtonVariant.PRIMARY,
                        on_press=self.submit,
                        style=Style(min_height=60),
                    ),
                    spacing=10,
                ),
                Spacer(14),
                Label(
                    "PIN выдаёт логист. По умолчанию — последние 4 цифры номера.\nЗабыли код — попросите логиста выдать новый.",
                    style=Style(font_size=13, color=INK3),
                ),
                spacing=4,
                style=Style(padding=EdgeInsets.all(20)),
            ),
            style=Style(background=PAPER),
        )

    def fail(self, message: str) -> None:
        self.error = message
        self.error_label.text = message

    def submit(self) -> None:
        phone = self.phone.value.strip()
        pin = self.pin.value.strip()
        server = self.server.value.strip() or DEFAULT_SERVER

        if not phone or not pin:
            self.fail("Введите телефон и PIN")
            return

        try:
            data = Api(server).login(phone, pin)
        except NetworkError:
            self.fail("Сервер недоступен. Проверьте адрес и сеть.")
            return
        except ApiError as exc:
            self.fail(str(exc))
            return

        STATE.server = server
        STATE.token = data.get("token", "")
        STATE.courier = data.get("courier")
        STATE.online = True
        STATE.save()
        STATE.refresh_route()
        self.app.replace(RouteScreen())


class RouteScreen(Screen):
    title = "Маршрут"

    def on_sync(self) -> None:
        if self.is_current:
            self.refresh()

    def on_show(self) -> None:
        # первый показ уже получил свежий маршрут при входе — сеть не дёргаем дважды
        if not getattr(self, "_shown_once", False):
            self._shown_once = True
            return
        STATE.refresh_route()
        self.refresh()

    def build(self) -> Widget:
        courier = STATE.courier or {}
        shift = (STATE.route or {}).get("shift") or {}
        counts = STATE.counts()
        left = counts["total"] - counts["done"]
        next_stop = STATE.next_stop()

        header = Column(
            Row(
                Row(
                    Label(courier.get("name", ""), style=Style(font_size=14, bold=True, color=INK2)),
                    Button(
                        "Аккаунт",
                        variant=ButtonVariant.TEXT,
                        on_press=lambda: self.app.push(AccountScreen()),
                        style=Style(min_height=40),
                    ),
                    spacing=6,
                    align=Align.CENTER,
                ),
            ),
            mono(f"Маршрут {courier.get('route', '—')} · {shift.get('start', '')}–{shift.get('end', '')}"),
            Label(
                f"{left} из {counts['total']} осталось",
                style=Style(font_size=30, bold=True, color=INK),
            ),
            ProgressBar(counts["done"], maximum=max(counts["total"], 1)),
            spacing=6,
        )

        if STATE.online:
            updated = STATE.last_sync_at or hhmm((STATE.route or {}).get("serverTime", ""))
            status = Label(
                f"На связи · обновлено {updated}",
                style=Style(font_size=13, color=GREEN, background=GREEN_SOFT,
                            padding=EdgeInsets.symmetric(horizontal=12, vertical=8),
                            corner_radius=8),
            )
        else:
            queued = len(STATE.queue)
            tail = f" · {queued} ждёт отправки" if queued else ""
            status = Label(
                f"Нет сети · работаем офлайн{tail}",
                style=Style(font_size=13, color=AMBER, background=AMBER_SOFT,
                            padding=EdgeInsets.symmetric(horizontal=12, vertical=8),
                            corner_radius=8),
            )

        blocks: list[Widget] = [header, status]

        if next_stop is not None:
            blocks.append(self.next_card(next_stop))

        rest = [s for s in STATE.stops() if next_stop is None or s.get("id") != next_stop.get("id")]
        if rest:
            blocks.append(mono("Дальше по маршруту"))
            for item in rest:
                blocks.append(self.row(item))
        elif next_stop is None:
            blocks.append(
                Label("На сегодня точек нет. Маршрут появится после синхронизации.", style=MUTED)
            )

        blocks.append(Spacer(6))
        blocks.append(
            Row(
                Button(
                    "Смена",
                    variant=ButtonVariant.OUTLINED,
                    on_press=lambda: self.app.push(ShiftScreen()),
                    style=Style(min_height=50),
                ),
                Button(
                    "Обновить",
                    variant=ButtonVariant.TEXT,
                    on_press=self.reload,
                    style=Style(min_height=50),
                ),
                spacing=8,
            )
        )

        return ScrollView(
            Column(*blocks, spacing=12, style=Style(padding=EdgeInsets.all(16))),
            style=Style(background=PAPER),
        )

    def reload(self) -> None:
        ok = STATE.refresh_route()
        self.app.snackbar("Маршрут обновлён" if ok else "Нет сети — показываем сохранённый маршрут")
        self.refresh()

    def next_card(self, item: dict) -> Widget:
        late = item.get("lateMin") or 0
        badge = chip(f"+{late} мин", AMBER, AMBER_SOFT) if late else chip("в графике", GREEN, GREEN_SOFT)

        return card(
            mono(f"Следующая · точка {item['seq']}"),
            Label(item.get("address", ""), style=Style(font_size=23, bold=True, color=INK)),
            Row(
                badge,
                Label(f"{item.get('win', '')} · {item.get('client', '')}", style=MUTED),
                spacing=8,
                align=Align.CENTER,
            ),
            Spacer(4),
            Button(
                "Открыть точку",
                variant=ButtonVariant.PRIMARY,
                on_press=lambda: self.app.push(StopScreen(stop_id=item["id"])),
                style=Style(min_height=56),
            ),
            Button(
                "Позвонить",
                variant=ButtonVariant.OUTLINED,
                on_press=lambda: self.call(item),
                style=Style(min_height=50),
            ),
            spacing=8,
        )

    def row(self, item: dict) -> Widget:
        status = item.get("status")
        if status == "done":
            subtitle = f"{item.get('win', '')} · доставлено {hhmm(item.get('doneAt', ''))}"
        elif item.get("outcome"):
            subtitle = f"{item.get('win', '')} · {REASON_LABEL.get(item['outcome'], 'нет дома')}"
        elif item.get("lateMin"):
            subtitle = f"{item.get('win', '')} · +{item['lateMin']} мин"
        else:
            subtitle = f"{item.get('win', '')} · ожидает"

        return ListTile(
            title=f"№{item['seq']}  {item.get('address', '')}",
            subtitle=subtitle,
            on_press=lambda: self.app.push(StopScreen(stop_id=item["id"])),
        )

    def call(self, item: dict) -> None:
        phone = item.get("phone", "")
        if self.app.copy(phone):
            self.app.snackbar(f"Номер {phone} скопирован")


class StopScreen(Screen):
    title = "Точка"

    def __init__(self, stop_id: int) -> None:
        super().__init__()
        self.stop_id = stop_id

    def build(self) -> Widget:
        item = STATE.stop(self.stop_id)
        if item is None:
            return Column(
                Label("Точка не найдена", style=Style(color=RED)),
                Button("К маршруту", on_press=self.app.pop),
                spacing=12,
                style=Style(padding=EdgeInsets.all(16)),
            )

        counts = STATE.counts()
        status = item.get("status")
        outcome = item.get("outcome")
        late = item.get("lateMin") or 0

        blocks: list[Widget] = [
            Row(Button("← Маршрут", variant=ButtonVariant.TEXT, on_press=self.app.pop,
                       style=Style(min_height=44))),
            mono(f"Точка {item['seq']} из {counts['total']}"),
            Label(item.get("address", ""), style=Style(font_size=24, bold=True, color=INK)),
        ]

        if late:
            blocks.append(Row(chip(f"+{late} мин", AMBER, AMBER_SOFT)))

        blocks.append(
            card(
                mono("Клиент"),
                Label(item.get("client", ""), style=Style(font_size=18, bold=True, color=INK)),
                Label(item.get("phone", ""), style=Style(font_size=15, color=INK2)),
                Divider(),
                Label(f"{item.get('win', '')} · доставка", style=MUTED),
                Label(money(item.get("amount", 0)), style=Style(font_size=22, bold=True, color=INK)),
                Label(
                    "наличными" if item.get("payment") == "cash" else "оплачено картой",
                    style=Style(font_size=13, color=INK3),
                ),
                spacing=6,
            )
        )

        if status == "pending" and not outcome:
            blocks.extend(
                [
                    Spacer(4),
                    Button(
                        "Доставлено",
                        variant=ButtonVariant.PRIMARY,
                        on_press=self.deliver,
                        style=Style(min_height=64),
                    ),
                    Button(
                        "Никого дома",
                        variant=ButtonVariant.OUTLINED,
                        on_press=self.not_home,
                        style=Style(min_height=56, background=SURFACE, border=Border(width=2, color=RED)),
                    ),
                    Row(
                        Button("Позвонить", variant=ButtonVariant.TEXT, on_press=self.call,
                               style=Style(min_height=48)),
                        Button("Перенести", variant=ButtonVariant.TEXT, on_press=self.move,
                               style=Style(min_height=48)),
                        spacing=8,
                    ),
                ]
            )
        elif status == "done":
            blocks.append(
                Row(
                    chip("доставлено", GREEN, GREEN_SOFT),
                    Label(hhmm(item.get("doneAt", "")), style=MUTED),
                    spacing=8,
                    align=Align.CENTER,
                )
            )
        else:
            blocks.append(
                Row(
                    chip("нет дома", AMBER, AMBER_SOFT),
                    Label(REASON_LABEL.get(outcome or "", ""), style=MUTED),
                    spacing=8,
                    align=Align.CENTER,
                )
            )

        return ScrollView(
            Column(*blocks, spacing=10, style=Style(padding=EdgeInsets.all(16))),
            style=Style(background=PAPER),
        )

    def call(self) -> None:
        item = STATE.stop(self.stop_id) or {}
        if self.app.copy(item.get("phone", "")):
            self.app.snackbar("Номер скопирован")

    def deliver(self) -> None:
        sent = STATE.deliver(self.stop_id)
        self.app.vibrate(40)
        self.app.snackbar(
            "Доставлено. Данные отправлены." if sent else "Сохранено. Отправим, когда появится сеть."
        )
        self.app.pop()

    def not_home(self) -> None:
        self.app.push(ReasonScreen(stop_id=self.stop_id))

    def move(self) -> None:
        self.app.snackbar("Перенос адреса делает логист — точка останется в маршруте")


class ReasonScreen(Screen):
    title = "Почему не доставили"

    def __init__(self, stop_id: int) -> None:
        super().__init__()
        self.stop_id = stop_id

    def build(self) -> Widget:
        item = STATE.stop(self.stop_id) or {}
        buttons = [
            Button(
                label,
                variant=ButtonVariant.OUTLINED,
                on_press=lambda code=code: self.choose(code),
                style=Style(min_height=62, background=SURFACE, corner_radius=12),
            )
            for code, label in REASONS
        ]

        return ScrollView(
            Column(
                Row(Button("← Точка", variant=ButtonVariant.TEXT, on_press=self.app.pop,
                           style=Style(min_height=44))),
                mono(f"Точка {item.get('seq', '')}"),
                Label(item.get("address", ""), style=Style(font_size=20, bold=True, color=INK)),
                Spacer(4),
                Label("Выберите причину — дальше нужно будет фото", style=MUTED),
                Spacer(4),
                *buttons,
                spacing=10,
                style=Style(padding=EdgeInsets.all(16)),
            ),
            style=Style(background=PAPER),
        )

    def choose(self, code: str) -> None:
        self.app.push(PhotoScreen(stop_id=self.stop_id, reason=code))


class PhotoScreen(Screen):
    title = "Фотоотчёт"

    def __init__(self, stop_id: int, reason: str) -> None:
        super().__init__()
        self.stop_id = stop_id
        self.reason = reason
        self.photo_path = ""
        self.photo_bytes = b""
        self.hint = "Сфотографируйте дверь или место, куда оставили пакет"

    def build(self) -> Widget:
        item = STATE.stop(self.stop_id) or {}
        self.comment = TextInput(placeholder="Комментарий (необязательно)", max_length=200,
                                 multiline=True)
        self.hint_label = Label(self.hint, style=Style(font_size=13, color=INK3))

        return ScrollView(
            Column(
                Row(Button("← Назад", variant=ButtonVariant.TEXT, on_press=self.app.pop,
                           style=Style(min_height=44))),
                Row(chip(REASON_LABEL.get(self.reason, "Нет дома"), AMBER, AMBER_SOFT)),
                Label(item.get("address", ""), style=Style(font_size=20, bold=True, color=INK)),
                self._preview(),
                self.hint_label,
                Button(
                    "Сфотографировать" if not self.photo_bytes else "Переснять",
                    variant=ButtonVariant.PRIMARY if not self.photo_bytes else ButtonVariant.OUTLINED,
                    on_press=self.take_photo,
                    style=Style(min_height=60),
                ),
                self.comment,
                Button(
                    "Отправить логисту",
                    variant=ButtonVariant.PRIMARY,
                    on_press=self.send,
                    enabled=bool(self.photo_bytes),
                    style=Style(min_height=60),
                ),
                spacing=10,
                style=Style(padding=EdgeInsets.all(16)),
            ),
            style=Style(background=PAPER),
        )

    def _preview(self) -> Widget:
        if not self.photo_bytes:
            return Column(
                Label("Фото не сделано", style=Style(font_size=15, color=INK3)),
                Label("Без фото отчёт не уйдёт", style=Style(font_size=12, color=INK3)),
                spacing=4,
                style=Style(background=SURFACE, border=Border(width=1, color=LINE),
                            corner_radius=12, padding=EdgeInsets.all(28),
                            align=Align.CENTER, width="match"),
            )

        size = max(1, round(len(self.photo_bytes) / 1024))
        if getattr(self.app, "platform", "desktop") == "android":
            return Image(self.photo_path, fit="cover", style=Style(height=240, corner_radius=12))

        return Column(
            Label("Фото прикреплено", style=Style(font_size=16, bold=True, color=GREEN)),
            Label(f"{size} КБ · в превью камера недоступна", style=Style(font_size=12, color=GREEN)),
            spacing=4,
            style=Style(background=GREEN_SOFT, corner_radius=12,
                        padding=EdgeInsets.all(24), align=Align.CENTER, width="match"),
        )

    def take_photo(self) -> None:
        if getattr(self.app, "platform", "desktop") == "android":
            picked = self.app.pick_image()
            if picked is None:
                self.hint = "Съёмка отменена"
                return
            self.photo_path = str(picked.path)
            self.photo_bytes = Path(picked.path).read_bytes()
        else:
            demo = APP_DIR / "assets" / "demo-photo.jpg"
            if not demo.exists():
                self.hint = "На этом устройстве камера недоступна"
                return
            self.photo_path = str(demo)
            self.photo_bytes = demo.read_bytes()

        self.hint = "Фото готово — проверьте и отправьте"
        self.app.vibrate(25)
        self.refresh()

    def send(self) -> None:
        if not self.photo_bytes:
            self.hint = "Сначала сделайте фото"
            self.refresh()
            return

        encoded = base64.b64encode(self.photo_bytes).decode("ascii")
        sent = STATE.report(
            self.stop_id,
            self.reason,
            self.comment.value.strip(),
            "data:image/jpeg;base64," + encoded,
        )
        self.app.vibrate(40)
        self.app.snackbar(
            "Отчёт отправлен. Логист увидит фото."
            if sent
            else "Сохранено. Отправим, когда появится сеть."
        )
        self.app.reset(RouteScreen())


def logout(app: App) -> None:
    """Завершает сессию курьера и возвращает на экран входа."""
    try:
        Api(STATE.server, STATE.token).logout()
    except Exception:  # noqa: BLE001 — выход не должен падать
        pass
    STATE.token = ""
    STATE.route = None
    STATE.queue = []
    STATE.save()
    app.reset(LoginScreen())


class AccountScreen(Screen):
    title = "Аккаунт"

    def build(self) -> Widget:
        courier = STATE.courier or {}
        online = STATE.online

        return ScrollView(
            Column(
                Row(Button("← Назад", variant=ButtonVariant.TEXT, on_press=self.app.pop,
                           style=Style(min_height=44))),
                mono("Вы вошли как"),
                Label(courier.get("name", ""), style=Style(font_size=24, bold=True, color=INK)),
                Label(courier.get("phone", ""), style=Style(font_size=16, color=INK2)),
                Spacer(6),
                card(
                    mono("Маршрут"),
                    Label(str(courier.get("route", "—")), style=Style(font_size=18, bold=True, color=INK)),
                    Divider(),
                    mono("Зона"),
                    Label(courier.get("area", ""), style=Style(font_size=15, color=INK2)),
                    Divider(),
                    mono("Сервер"),
                    Label(STATE.server, style=Style(font_size=13, color=INK3)),
                    spacing=6,
                ),
                Row(
                    chip("на связи" if online else "офлайн", GREEN if online else AMBER,
                         GREEN_SOFT if online else AMBER_SOFT),
                ),
                Spacer(6),
                Button(
                    "Выйти из аккаунта",
                    variant=ButtonVariant.OUTLINED,
                    on_press=self.logout,
                    style=Style(min_height=52, background=SURFACE,
                                border=Border(width=2, color=RED)),
                ),
                spacing=10,
                style=Style(padding=EdgeInsets.all(16)),
            ),
            style=Style(background=PAPER),
        )

    def logout(self) -> None:
        logout(self.app)


class ShiftScreen(Screen):
    title = "Смена"

    def build(self) -> Widget:
        counts = STATE.counts()
        courier = STATE.courier or {}
        queued = len(STATE.queue)

        def stat(label: str, value: str, color: str = INK) -> Row:
            return Row(
                Label(label, style=MUTED),
                Spacer(8),
                Label(value, style=Style(font_size=18, bold=True, color=color)),
            )

        return ScrollView(
            Column(
                Row(Button("← Маршрут", variant=ButtonVariant.TEXT, on_press=self.app.pop,
                           style=Style(min_height=44))),
                mono("Итоги смены"),
                Label(courier.get("name", ""), style=Style(font_size=22, bold=True, color=INK)),
                Spacer(4),
                card(
                    stat("Доставлено", f"{counts['done']} из {counts['total']}"),
                    Divider(),
                    stat("Нет дома", str(counts["failed"]), AMBER),
                    Divider(),
                    stat("Наличные к сдаче", money(counts["cash"]), GREEN),
                    spacing=10,
                ),
                Row(
                    chip(
                        f"в очереди: {queued}" if queued else "всё отправлено",
                        AMBER if queued else GREEN,
                        AMBER_SOFT if queued else GREEN_SOFT,
                    )
                ),
                Button(
                    "Синхронизировать",
                    variant=ButtonVariant.PRIMARY,
                    on_press=self.sync,
                    style=Style(min_height=56),
                ),
                Spacer(8),
                Button("Выйти из аккаунта", variant=ButtonVariant.TEXT, on_press=self.logout,
                       style=Style(min_height=48)),
                spacing=10,
                style=Style(padding=EdgeInsets.all(16)),
            ),
            style=Style(background=PAPER),
        )

    def sync(self) -> None:
        sent = STATE.flush()
        ok = STATE.refresh_route()
        if not ok:
            self.app.snackbar("Нет сети — попробуйте позже")
        elif sent:
            self.app.snackbar(f"Отправлено операций: {sent}")
        else:
            self.app.snackbar("Всё уже синхронизировано")
        self.refresh()

    def logout(self) -> None:
        logout(self.app)


# ---------------------------------------------------------------------------
# запуск
# ---------------------------------------------------------------------------


AUTO_SYNC_MS = 30_000


def _sync_job() -> bool:
    """Фоновая задача: отправить очередь и обновить маршрут."""
    STATE.last_sent = STATE.flush()
    STATE.last_ok = STATE.refresh_route()
    return True


def _finish_sync(app: App) -> None:
    STATE.syncing = False
    screen = app.screen
    if screen is not None and hasattr(screen, "on_sync"):
        screen.on_sync()


def _auto_sync(app: App) -> None:
    if not STATE.token or STATE.syncing:
        return
    STATE.syncing = True
    try:
        app.run_job(_sync_job).then(lambda *_: _finish_sync(app))
    except Exception:  # noqa: BLE001 — таймер не должен падать
        STATE.syncing = False


def main() -> None:
    global STATE
    theme = Theme("svoe", {
        "PRIMARY": GREEN,
        "ACCENT": GREEN,
        "BACKGROUND": PAPER,
        "SURFACE": SURFACE,
        "TEXT": INK,
        "TEXT_MUTED": INK2,
        "SUCCESS": GREEN,
        "WARNING": AMBER,
        "ERROR": RED,
    })
    app = App("Своё Курьер", theme=theme)
    STATE = State(app)

    app.set_interval(AUTO_SYNC_MS, lambda: _auto_sync(app))

    if STATE.token and STATE.courier:
        app.run(RouteScreen())
    else:
        app.run(LoginScreen())


if __name__ == "__main__":
    main()
