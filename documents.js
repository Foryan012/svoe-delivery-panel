"use strict";

/**
 * Печатные документы пульта: путевой лист курьера и накладная на заказ.
 * Рендерятся на сервере как самостоятельные HTML-страницы формата A4:
 * логист открывает их в новой вкладке и печатает средствами браузера.
 */

const db = require("./db");

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]
));

const money = (n) => Number(n).toLocaleString("ru-RU") + " ₽";
const pad = (n) => (n < 10 ? "0" : "") + n;
const hhmm = (s) => {
  const m = String(s || "").match(/T(\d{2}:\d{2})/);
  return m ? m[1] : "—";
};

function today() {
  const d = new Date();
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} в ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const REASON_LABEL = {
  not_home: "нет дома",
  no_answer: "не дозвонился",
  refused: "отказ",
  wrong_address: "неверный адрес"
};

const STYLES = `
  @page { size: A4 portrait; margin: 14mm 12mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: #E9EAE2; color: #15181B;
    font: 11pt/1.35 "Segoe UI", Arial, sans-serif;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .toolbar {
    position: sticky; top: 0; z-index: 5; display: flex; gap: 10px; align-items: center;
    padding: 10px 16px; background: #15181B; color: #fff; font-size: 12px;
  }
  .toolbar a { color: #DCEAE2; text-decoration: none; border-bottom: 1px dotted #DCEAE2; }
  .toolbar button {
    margin-left: auto; background: #0E5C43; color: #fff; border: 0; border-radius: 5px;
    padding: 8px 16px; font: 600 12.5px "Segoe UI", Arial, sans-serif; cursor: pointer;
  }
  .sheet {
    width: 186mm; min-height: 267mm; margin: 16px auto; padding: 14mm 12mm;
    background: #fff; box-shadow: 0 8px 30px rgba(21,24,27,.18);
  }
  .mono { font-family: Consolas, "Courier New", monospace; letter-spacing: .08em; text-transform: uppercase; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px;
    border-bottom: 2px solid #15181B; padding-bottom: 8px; }
  .brand { display: flex; align-items: center; gap: 7px; font-weight: 700; font-size: 13pt; letter-spacing: -.01em; }
  .brand i { width: 14px; height: 14px; border: 2px solid #15181B; border-radius: 50%; position: relative; display: block; }
  .brand i::after { content: ""; position: absolute; inset: 3px; background: #0E5C43; border-radius: 50%; }
  .brand small { display: block; font-weight: 400; font-size: 7.5pt; color: #4A5052; letter-spacing: .02em; }
  .title { text-align: right; }
  .title b { display: block; font-size: 15pt; letter-spacing: .04em; }
  .title span { font-family: Consolas, monospace; font-size: 9pt; color: #4A5052; }

  .meta { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 18px; padding: 9px 0 10px;
    border-bottom: 1px solid #D3D6C7; }
  .meta span { display: block; font-family: Consolas, monospace; font-size: 7pt; letter-spacing: .1em;
    text-transform: uppercase; color: #7B8280; }
  .meta b { display: block; font-size: 9.5pt; font-weight: 600; margin-top: 1px; }

  table { width: 100%; border-collapse: collapse; margin-top: 10px; }
  th { text-align: left; font-family: Consolas, monospace; font-size: 7pt; letter-spacing: .08em;
    text-transform: uppercase; color: #4A5052; border-bottom: 1.5px solid #15181B; padding: 5px 4px; }
  td { padding: 5px 4px; border-bottom: 1px solid #E0E2D7; font-size: 9pt; vertical-align: top; }
  tr.done td { color: #4A5052; }
  tr.off td { background: #FBF3E2; }
  .c-n { width: 7mm; text-align: center; }
  .c-win { width: 23mm; white-space: nowrap; font-family: Consolas, monospace; font-size: 8pt; }
  .c-tel { width: 29mm; white-space: nowrap; font-size: 7.5pt; color: #4A5052; }
  .c-sum { width: 17mm; text-align: right; white-space: nowrap; }
  .c-pay { width: 13mm; white-space: nowrap; }
  .c-mark { width: 25mm; }
  .c-sign { width: 22mm; }
  td { line-height: 1.25; }
  .addr { font-weight: 600; }
  .addr small { display: block; font-weight: 400; color: #7B8280; font-size: 7.5pt; }
  .num { font-variant-numeric: tabular-nums; }

  .totals { display: flex; gap: 22px; flex-wrap: wrap; margin-top: 10px; padding: 7px 0;
    border-top: 1.5px solid #15181B; border-bottom: 1px solid #D3D6C7; }
  .totals div { font-size: 9pt; }
  .totals span { font-family: Consolas, monospace; font-size: 7pt; letter-spacing: .08em;
    text-transform: uppercase; color: #7B8280; display: block; }
  .totals b { font-size: 10.5pt; }

  .sign { display: flex; gap: 28px; margin-top: 22px; }
  .sign div { flex: 1; }
  .sign .line { border-bottom: 1px solid #15181B; height: 26px; }
  .sign span { font-family: Consolas, monospace; font-size: 7pt; letter-spacing: .08em;
    text-transform: uppercase; color: #7B8280; }
  .note { margin-top: 14px; font-size: 7.5pt; color: #7B8280; line-height: 1.45; }

  .party { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin: 10px 0 4px;
    border-top: 1px solid #D3D6C7; border-bottom: 1px solid #D3D6C7; padding: 8px 0; }
  .party span { font-family: Consolas, monospace; font-size: 7pt; letter-spacing: .1em;
    text-transform: uppercase; color: #7B8280; }
  .party b { display: block; font-size: 9.5pt; margin-top: 2px; }
  .party small { display: block; font-size: 8.5pt; color: #4A5052; margin-top: 1px; }

  .stamp { display: inline-block; border: 1.2px solid #0E5C43; color: #0E5C43; border-radius: 2px;
    padding: 1px 4px; font-family: Consolas, monospace; font-size: 6.5pt; letter-spacing: .1em;
    text-transform: uppercase; transform: rotate(-3deg); }

  @media print {
    body { background: #fff; }
    .toolbar { display: none; }
    .sheet { width: auto; min-height: 0; margin: 0; padding: 0; box-shadow: none; }
    tr { break-inside: avoid; }
  }
`;

function page(title, body) {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<div class="toolbar">
  <span>Печать документа</span>
  <a href="/">← вернуться в пульт</a>
  <button data-print>Печать</button>
</div>
<div class="sheet">
${body}
</div>
<script src="/print.js" defer></script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ */
/* путевой лист                                                        */
/* ------------------------------------------------------------------ */

function renderRouteSheet(state, courierId) {
  const courier = state.couriers.find((c) => c.id === courierId);
  if (!courier) throw new db.ApiError(404, "Курьер не найден");

  const list = state.stops.filter((s) => s.courierId === courier.id);
  if (!list.length) throw new db.ApiError(404, "В маршруте нет точек");

  const cash = list.filter((s) => s.status === "done" && s.payment === "cash")
    .reduce((a, s) => a + s.amount, 0);
  const card = list.filter((s) => s.status === "done" && s.payment === "card")
    .reduce((a, s) => a + s.amount, 0);
  const returns = list.filter((s) => s.outcome).length;

  const rows = list.map((s) => {
    let mark = "";
    let cls = "";
    if (s.status === "done") {
      cls = "done";
      mark = '<span class="stamp">доставлено ' + hhmm(s.doneAt) + "</span>";
    } else if (s.outcome) {
      cls = "off";
      mark = '<span class="stamp" style="border-color:#9A5B00;color:#9A5B00">' +
        (REASON_LABEL[s.outcome] || s.outcome) + (s.report && s.report.photo ? " · фото" : "") + "</span>";
    } else if (s.status === "cancelled") {
      cls = "off";
      mark = "отменена";
    }

    return `<tr class="${cls}">
      <td class="c-n num">${s.seq}</td>
      <td class="c-win">${esc(s.win)}</td>
      <td class="addr">${esc(s.address)}${s.moved ? "<small>адрес изменён</small>" : ""}</td>
      <td>${esc(s.client)}</td>
      <td class="c-tel">${esc(s.phone)}</td>
      <td class="c-sum num">${money(s.amount)}</td>
      <td class="c-pay">${s.payment === "cash" ? "нал." : "карта"}</td>
      <td class="c-mark">${mark}</td>
      <td class="c-sign"></td>
    </tr>`;
  }).join("");

  const body = `
  <div class="head">
    <div class="brand"><i></i><div>Своё<small>фермерские продукты · доставка</small></div></div>
    <div class="title">
      <b>ПУТЕВОЙ ЛИСТ</b>
      <span>маршрут ${courier.route} · ${list.length} точек</span>
    </div>
  </div>

  <div class="meta">
    <div><span>Смена</span><b>${esc(state.shift ? state.shift.label : "—")}</b></div>
    <div><span>Курьер</span><b>${esc(courier.name)}</b></div>
    <div><span>Телефон</span><b>${esc(courier.phone)}</b></div>
    <div><span>Зона</span><b>${esc(courier.area)}</b></div>
    <div><span>Выдано</span><b>${today()}</b></div>
    <div><span>Логист</span><b>Ирина Ковалёва</b></div>
  </div>

  <table>
    <thead>
      <tr>
        <th class="c-n">№</th>
        <th class="c-win">Окно</th>
        <th>Адрес</th>
        <th>Клиент</th>
        <th>Телефон</th>
        <th class="c-sum">Сумма</th>
        <th class="c-pay">Оплата</th>
        <th class="c-mark">Отметка</th>
        <th class="c-sign">Подпись</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  <div class="totals">
    <div><span>Точек</span><b class="num">${list.length}</b></div>
    <div><span>Наличными</span><b class="num">${money(cash)}</b></div>
    <div><span>Картой</span><b class="num">${money(card)}</b></div>
    <div><span>Не доставлено</span><b class="num">${returns + list.filter((s) => s.status === "cancelled" && !s.outcome).length}</b></div>
  </div>

  <div class="sign">
    <div><div class="line"></div><span>Подпись курьера</span></div>
    <div><div class="line"></div><span>Подпись логиста</span></div>
  </div>

  <p class="note">
    Путевой лист сформирован автоматически. Отметки о доставке и фотоотчёты «клиента нет дома»
    хранятся в системе и доступны в пульте логиста. При расхождении кассы действует отметка курьера.
  </p>`;

  return page("Путевой лист · " + courier.name, body);
}

/* ------------------------------------------------------------------ */
/* накладная                                                           */
/* ------------------------------------------------------------------ */

function renderInvoice(state, stopId) {
  const stop = state.stops.find((s) => s.id === Number(stopId));
  if (!stop) throw new db.ApiError(404, "Точка не найдена");
  const courier = state.couriers.find((c) => c.id === stop.courierId);

  const items = stop.items && stop.items.length
    ? stop.items
    : [{ name: "Заказ продуктов", qty: 1, price: stop.amount }];

  let total = 0;
  const rows = items.map((it, i) => {
    const sum = Number(it.qty) * Number(it.price);
    total += sum;
    return `<tr>
      <td class="c-n">${i + 1}</td>
      <td>${esc(it.name)}</td>
      <td class="num" style="width:18mm">${it.qty}</td>
      <td class="num" style="width:22mm">${money(it.price)}</td>
      <td class="c-sum num">${money(sum)}</td>
    </tr>`;
  }).join("");

  const status = stop.status === "done"
    ? '<span class="stamp">доставлено ' + hhmm(stop.doneAt) + "</span>"
    : stop.outcome
      ? '<span class="stamp" style="border-color:#9A5B00;color:#9A5B00">' +
        (REASON_LABEL[stop.outcome] || stop.outcome) + "</span>"
      : stop.status === "cancelled"
        ? '<span class="stamp" style="border-color:#9B211A;color:#9B211A">отменена</span>'
        : '<span class="stamp" style="border-color:#7B8280;color:#7B8280">ожидает</span>';

  const body = `
  <div class="head">
    <div class="brand"><i></i><div>Своё<small>фермерские продукты · доставка</small></div></div>
    <div class="title">
      <b>НАКЛАДНАЯ № ${stop.seq}</b>
      <span>от ${today()}</span>
    </div>
  </div>

  <div class="party">
    <div>
      <span>Поставщик</span>
      <b>ООО «Своё»</b>
      <small>фермерские продукты · ИНН 7700000000</small>
    </div>
    <div>
      <span>Получатель</span>
      <b>${esc(stop.client)}</b>
      <small>${esc(stop.phone)}</small>
    </div>
    <div>
      <span>Адрес доставки</span>
      <b>${esc(stop.address)}</b>
      <small>окно ${esc(stop.win)}</small>
    </div>
    <div>
      <span>Курьер</span>
      <b>${esc(courier ? courier.name : "—")}</b>
      <small>маршрут ${courier ? courier.route : "—"}</small>
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th class="c-n">№</th>
        <th>Наименование</th>
        <th class="num">Кол-во</th>
        <th class="num">Цена</th>
        <th class="c-sum">Сумма</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
    <tfoot>
      <tr>
        <td colspan="4" style="text-align:right;font-weight:700;border-bottom:0">Итого</td>
        <td class="c-sum num" style="font-weight:700;font-size:11pt;border-bottom:0">${money(total)}</td>
      </tr>
    </tfoot>
  </table>

  <div class="totals">
    <div><span>Способ оплаты</span><b>${stop.payment === "cash" ? "наличными при получении" : "картой при получении"}</b></div>
    <div><span>Статус</span><b>${status}</b></div>
    <div><span>Заказ</span><b class="num">№ ${stop.seq}</b></div>
  </div>

  <p class="note">
    НДС не облагается. Товар передан в упаковке производителя. Претензии по количеству и качеству
    принимаются в момент передачи заказа. Подписывая накладную, получатель подтверждает состав заказа.
  </p>

  <div class="sign">
    <div><div class="line"></div><span>Курьер</span></div>
    <div><div class="line"></div><span>Получатель</span></div>
  </div>`;

  return page("Накладная № " + stop.seq, body);
}

module.exports = { renderRouteSheet, renderInvoice };
