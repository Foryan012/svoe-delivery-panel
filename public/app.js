"use strict";

/**
 * Клиент пульта. Всё состояние — на сервере (REST + SQLite).
 * В браузере: сессия в HttpOnly-cookie, выбранный курьер/точка/клиент и фильтры.
 */

(function () {
  const S = {
    user: null,
    data: null,
    view: "shift",
    sel: null,
    stop: null,
    filter: "all",
    q: "",
    clients: [],
    clientQ: "",
    clientId: null,
    clientDetail: null,
    editingClient: null,
    orderClient: null,
    cancelStopId: null,
    busy: false
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]
  ));

  const money = (n) => Number(n).toLocaleString("ru-RU") + " ₽";
  const clockPart = (s) => {
    const m = String(s || "").match(/T(\d{2}:\d{2})/);
    return m ? m[1] : "";
  };
  const datePart = (s) => {
    const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}.${m[2]}.${m[1]}` : "";
  };
  const initials = (name) => String(name || "")
    .split(" ").filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

  function plural(n, one, few, many) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  }

  /* ------------------------------------------------------------------ */
  /* REST                                                               */
  /* ------------------------------------------------------------------ */

  async function api(path, opts) {
    const options = opts || {};
    const headers = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    const res = await fetch("/api" + path, {
      method: options.method || "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      cache: "no-store"
    });

    let payload = null;
    try { payload = await res.json(); } catch { /* пустой ответ */ }

    if (!res.ok) {
      const err = new Error((payload && payload.error) || "Ошибка " + res.status);
      err.status = res.status;
      if (res.status === 401 && !path.startsWith("/auth/")) showLogin();
      throw err;
    }
    return payload;
  }

  /* ------------------------------------------------------------------ */
  /* вход                                                               */
  /* ------------------------------------------------------------------ */

  function showLogin() {
    $("appView").hidden = true;
    $("loginView").hidden = false;
    $("loginErr").textContent = "";
    setTimeout(() => $("loginUser").focus(), 40);
  }

  function showApp() {
    $("loginView").hidden = true;
    $("appView").hidden = false;
    $("userName").textContent = S.user.name;
    $("userName2").textContent = S.user.name;
    $("userAv").textContent = initials(S.user.name);
    $("userRole").textContent = S.user.role === "logist" ? "логист смены" : S.user.role;
  }

  async function boot() {
    try {
      const me = await api("/auth/me");
      S.user = me.user;
      showApp();
      await load(true);
    } catch {
      showLogin();
    }
  }

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const login = $("loginUser").value.trim();
    const password = $("loginPass").value;
    if (!login || !password) {
      $("loginErr").textContent = "Введите логин и пароль";
      return;
    }
    $("loginSubmit").disabled = true;
    $("loginErr").textContent = "";
    try {
      await api("/auth/login", { method: "POST", body: { login, password } });
      $("loginPass").value = "";
      await boot();
    } catch (err) {
      $("loginErr").textContent = err.message;
    } finally {
      $("loginSubmit").disabled = false;
    }
  });

  function closeMenu() {
    $("userMenu").hidden = true;
    $("userBtn").setAttribute("aria-expanded", "false");
  }

  $("userBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    const open = $("userMenu").hidden;
    $("userMenu").hidden = !open;
    $("userBtn").setAttribute("aria-expanded", String(open));
  });

  document.addEventListener("click", (e) => {
    if (!$("userBox").contains(e.target)) closeMenu();
  });

  $("btnLogout").addEventListener("click", async () => {
    closeMenu();
    try { await api("/auth/logout", { method: "POST" }); } catch { /* всё равно выходим */ }
    location.reload();
  });

  $("btnPassword").addEventListener("click", () => {
    closeMenu();
    $("passwordForm").reset();
    $("pwErr").textContent = "";
    $("dlgPassword").showModal();
    setTimeout(() => $("pwCurrent").focus(), 40);
  });

  $("passwordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const current = $("pwCurrent").value;
    const next = $("pwNext").value;
    const repeat = $("pwRepeat").value;
    const fail = (msg) => { $("pwErr").textContent = msg; };

    if (next.length < 6) return fail("Новый пароль короче 6 символов");
    if (next !== repeat) return fail("Пароли не совпадают");

    try {
      await api("/auth/password", { method: "POST", body: { current, next } });
      $("dlgPassword").close();
      toast("Пароль изменён. Другие сессии закрыты.");
    } catch (err) {
      fail(err.message);
    }
  });

  /* ------------------------------------------------------------------ */
  /* навигация                                                          */
  /* ------------------------------------------------------------------ */

  function setView(view) {
    S.view = view;
    document.querySelectorAll(".nav__btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.view === view);
    });
    $("viewShift").hidden = view !== "shift";
    $("viewClients").hidden = view !== "clients";
    if (view === "clients") loadClients();
  }

  document.querySelector(".nav").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-view]");
    if (btn) setView(btn.dataset.view);
  });

  /* ------------------------------------------------------------------ */
  /* данные смены                                                       */
  /* ------------------------------------------------------------------ */

  const couriers = () => (S.data ? S.data.couriers : []);
  const stops = () => (S.data ? S.data.stops : []);
  const courierById = (id) => couriers().find((c) => c.id === id) || null;
  const stopById = (id) => stops().find((s) => s.id === Number(id)) || null;
  const selected = () => courierById(S.sel);
  const stopsOf = (id) => stops().filter((s) => s.courierId === id);

  function defaultCourier(data) {
    const list = data ? data.couriers : couriers();
    return (list.find((c) => c.state === "risk") || list[0] || {}).id || null;
  }

  function setApi(kind) {
    const box = $("apiStatus");
    box.className = "api " + (kind === "ok" ? "is-ok" : kind === "err" ? "is-err" : "is-wait");
    $("apiText").textContent = kind === "ok" ? "на связи" : kind === "err" ? "нет связи" : "подключение";
  }

  function showBanner(text) {
    $("bannerText").textContent = text;
    $("banner").hidden = false;
  }
  function hideBanner() { $("banner").hidden = true; }

  let toastTimer;
  function toast(msg, isError) {
    const box = $("toast");
    box.textContent = msg;
    box.classList.toggle("is-err", !!isError);
    box.classList.add("is-on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove("is-on"), 4600);
  }

  function apply(data) {
    S.data = data;
    if (!S.sel || !data.couriers.some((c) => c.id === S.sel)) S.sel = defaultCourier(data);
    if (S.stop != null && !data.stops.some((s) => s.id === S.stop && s.courierId === S.sel)) {
      S.stop = null;
    }
    renderShift();
  }

  async function load(showErrors) {
    try {
      const data = await api("/state");
      apply(data);
      setApi("ok");
      hideBanner();
      return true;
    } catch (err) {
      if (err.status === 401) return false;
      setApi("err");
      if (showErrors) showBanner("Нет связи с API: " + err.message + ". Проверьте, что сервер запущен.");
      return false;
    }
  }

  async function mutate(request, okText) {
    if (S.busy) return false;
    S.busy = true;
    document.body.classList.add("is-busy");
    try {
      const res = await request();
      if (res && res.state) apply(res.state);
      if (okText) toast(okText);
      setApi("ok");
      hideBanner();
      return true;
    } catch (err) {
      if (err.status !== 401) toast(err.message, true);
      return false;
    } finally {
      S.busy = false;
      document.body.classList.remove("is-busy");
    }
  }

  /* ------------------------------------------------------------------ */
  /* отрисовка смены                                                    */
  /* ------------------------------------------------------------------ */

  function badge(c) {
    if (c.state === "risk") return '<span class="badge badge--risk">+' + c.lateMax + " мин</span>";
    if (c.state === "off") return '<span class="badge badge--off">офлайн</span>';
    if (c.state === "done") return '<span class="badge badge--done">закрыта</span>';
    return '<span class="badge badge--ok">в графике</span>';
  }

  function matches(c) {
    if (S.filter !== "all" && c.state !== S.filter) return false;
    if (!S.q) return true;
    const q = S.q.toLowerCase();
    if (c.name.toLowerCase().includes(q)) return true;
    if (String(c.route) === q || ("маршрут " + c.route).includes(q)) return true;
    return stopsOf(c.id).some((s) => s.address.toLowerCase().includes(q));
  }

  function renderShift() {
    if (!S.data) return;
    renderKpi();
    renderMeta();
    renderCrew();
    renderHead();
    renderTable();
    renderActbar();
    renderAlerts();
    renderLog();
  }

  function renderMeta() {
    const d = S.data;
    if (d.shift) {
      $("shiftLabel").textContent = "Смена " + d.shift.label;
      const a = Date.parse(d.shift.startsAt);
      const b = Date.parse(d.shift.endsAt);
      const pct = Math.max(0, Math.min(100, ((Date.now() - a) / (b - a)) * 100));
      $("shiftline").style.width = pct.toFixed(1) + "%";
    }
    $("logTime").textContent = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    $("navClientsCount").textContent = d.kpi.clients;
  }

  function renderKpi() {
    const k = S.data.kpi;
    $("kpiOrders").textContent = k.orders;
    $("kpiDone").textContent = k.delivered;
    $("kpiWindow").textContent = k.inWindow == null ? "—" : k.inWindow + "%";
    $("kpiRisks").textContent = k.risks;
    $("kpiOff").textContent = k.offline;
    $("kpiCash").innerHTML = Number(k.cash).toLocaleString("ru-RU") + ' <span class="cur">\u20BD</span>';
  }

  function renderCrew() {
    const counts = { all: couriers().length, risk: 0, off: 0, ok: 0, done: 0 };
    couriers().forEach((c) => { counts[c.state] = (counts[c.state] || 0) + 1; });
    document.querySelectorAll("#chips em").forEach((em) => {
      em.textContent = counts[em.dataset.c] || 0;
    });

    const shown = couriers().filter(matches);
    $("crewCount").textContent = shown.length + " из " + couriers().length;

    if (!shown.length) {
      $("crewList").innerHTML =
        '<div class="empty"><b>Никого не нашли</b><p>Проверьте фильтр или запрос — поиск идёт по имени, номеру маршрута и адресам.</p>' +
        '<button class="btn" id="clearSearch">Сбросить поиск</button></div>';
      return;
    }

    $("crewList").innerHTML = shown.map((c) => {
      const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
      return (
        '<button class="crew' + (c.id === S.sel ? " is-sel" : "") + (c.state === "off" ? " is-off" : "") +
        '" data-crew="' + c.id + '" aria-pressed="' + (c.id === S.sel) + '">' +
          '<span class="crew__av">' + initials(c.name) + "</span>" +
          '<span class="crew__main">' +
            '<span class="crew__top"><b>' + esc(c.name) + "</b>" + badge(c) + "</span>" +
            '<span class="crew__sub">маршрут ' + c.route + " · " +
              (c.state === "off" ? c.syncMinutes + " мин без связи" : c.syncMinutes + " мин назад") + "</span>" +
            '<span class="crew__bar"><i style="width:' + pct + '%"></i></span>' +
          "</span>" +
          '<span class="crew__cnt">' + c.done + "/" + c.total + "</span>" +
        "</button>"
      );
    }).join("");
  }

  function renderHead() {
    const c = selected();
    if (!c) { $("routeHead").innerHTML = ""; return; }
    const rest = c.total - c.done;
    $("routeHead").innerHTML =
      '<div class="route-head__main">' +
        "<h2>" + esc(c.name) + badge(c) + "</h2>" +
        '<div class="route-head__meta">' +
          "<span>маршрут <b>" + c.route + "</b></span>" +
          "<span>" + esc(c.area) + "</span>" +
          "<span>осталось <b>" + rest + "</b> из " + c.total + "</span>" +
          "<span>синхронизация: <b>" + (c.syncMinutes ? c.syncMinutes + " мин назад" : "только что") + "</b></span>" +
        "</div>" +
      "</div>" +
      '<div class="route-head__acts">' +
        '<button class="btn" data-act="route-sheet" title="Печатный путевой лист на A4">Путевой лист</button>' +
        '<button class="btn" data-act="access" title="Телефон и PIN курьера">Доступ</button>' +
        '<button class="btn" data-act="call">Позвонить</button>' +
        '<button class="btn" data-act="sms-crew">SMS курьеру</button>' +
      "</div>";
  }

  const REASON_LABEL = {
    not_home: "нет дома",
    no_answer: "не дозвонился",
    refused: "отказ",
    wrong_address: "неверный адрес"
  };

  function stopStatus(s, isNext) {
    if (s.outcome) {
      return '<span class="st st--risk" title="' + esc(REASON_LABEL[s.outcome] || s.outcome) + '">нет дома' +
        (s.report && s.report.photo ? " · фото" : "") + "</span>";
    }
    if (s.status === "cancelled") return '<span class="st st--cancel">отменена</span>';
    if (s.status === "done") return '<span class="st st--done">✓ ' + clockPart(s.doneAt) + "</span>";
    if (s.lateMin > 0) return '<span class="st st--risk">+' + s.lateMin + " мин</span>";
    if (s.moved) return '<span class="st st--moved">адрес изменён</span>';
    if (isNext) return '<span class="st st--next">в пути</span>';
    return '<span class="st st--wait">ожидает</span>';
  }

  function renderTable() {
    const c = selected();
    const body = $("routeBody");
    if (!c) { body.innerHTML = ""; return; }

    const list = stopsOf(c.id);
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="6"><div class="empty"><b>Маршрут пуст</b><p>Все точки переданы другим курьерам.</p>' +
        '<button class="btn" data-goto-clients="1">Добавить заказ</button></div></td></tr>';
      return;
    }

    body.innerHTML = list.map((s) => {
      const isNext = s.id === c.nextStopId;
      const cls = [
        s.status === "done" ? "is-done" : "",
        s.outcome ? "is-notdel" : "",
        s.status === "pending" && s.lateMin > 0 ? "is-risk" : "",
        S.stop === s.id ? "is-sel" : ""
      ].filter(Boolean).join(" ");
      let eta = "";
      if (s.status === "pending") {
        eta = s.lateMin > 0
          ? '<span class="eta eta--late">≈ +' + s.lateMin + " мин</span>"
          : '<span class="eta">в окне</span>';
      }
      return (
        '<tr class="' + cls + '" data-stop="' + s.id + '" tabindex="0" aria-selected="' + (S.stop === s.id) + '">' +
          '<td><span class="n">' + s.seq + "</span></td>" +
          '<td><span class="win">' + esc(s.win) + "</span>" + eta + "</td>" +
          '<td class="addr">' + esc(s.address) +
            (s.transferredFrom ? "<small>передана с маршрута " + esc(s.transferredFrom) + "</small>" : "") + "</td>" +
          '<td class="cl">' + esc(s.client) + "<small>" + esc(s.phone) + "</small></td>" +
          '<td class="pay">' + money(s.amount) + "<small>" + (s.payment === "cash" ? "наличными" : "картой") + "</small></td>" +
          "<td>" + stopStatus(s, isNext) + "</td>" +
        "</tr>"
      );
    }).join("");
  }

  function renderActbar() {
    const host = $("actbar");
    const s = S.stop ? stopById(S.stop) : null;

    if (!s) {
      host.innerHTML = '<div class="hint"><span class="mono" style="color:var(--ink-3)">подсказка</span> Выберите точку, чтобы передать её или изменить адрес.</div>';
      return;
    }

    let actions;
    let thumb = "";
    let extra = "";

    if (s.outcome) {
      const report = s.report;
      if (report && report.photo) {
        thumb = '<button class="thumb" data-act="photo" aria-label="Открыть фотоотчёт">' +
          '<img src="' + esc(report.photo) + '" alt="Фото с места доставки"></button>';
      }
      extra = '<span class="actbar__sub actbar__sub--report">' +
        esc(REASON_LABEL[s.outcome] || s.outcome) +
        (report && report.comment ? " · " + esc(report.comment) : "") +
        (report ? " · " + clockPart(report.at) : "") + "</span>";
      actions =
        (report ? '<button class="btn btn--primary" data-act="photo">Фотоотчёт</button>' : "") +
        '<button class="btn" data-act="invoice">Накладная</button>' +
        '<button class="btn" data-act="sms-client"' + (s.smsSent ? " disabled" : "") + ">" +
        (s.smsSent ? "Клиент предупреждён" : "SMS клиенту") + "</button>";
    } else if (s.status === "done") {
      actions = '<span class="st st--done">доставлено в ' + clockPart(s.doneAt) + "</span>" +
        '<button class="btn" data-act="invoice">Накладная</button>' +
        '<button class="btn" data-act="sms-client"' + (s.smsSent ? " disabled" : "") + ">" +
        (s.smsSent ? "Клиент предупреждён" : "SMS клиенту") + "</button>";
    } else if (s.status === "cancelled") {
      actions = '<span class="st st--cancel">отменена логистом</span>' +
        '<button class="btn" data-act="invoice">Накладная</button>';
    } else {
      actions =
        '<button class="btn btn--primary" data-act="transfer">Передать курьеру</button>' +
        '<button class="btn" data-act="addr">Изменить адрес</button>' +
        '<button class="btn" data-act="invoice">Накладная</button>' +
        '<button class="btn" data-act="sms-client"' + (s.smsSent ? " disabled" : "") + ">" +
        (s.smsSent ? "Клиент предупреждён" : "SMS клиенту") + "</button>" +
        '<button class="btn btn--danger" data-act="cancel-stop">Отменить</button>';
    }

    host.innerHTML =
      '<div class="actbar">' +
        thumb +
        '<div class="actbar__info">' +
          '<span class="mono">Точка ' + s.seq + " из " + selected().total + " · " + money(s.amount) +
            (s.payment === "cash" ? " наличными" : " картой") +
            (s.lateMin ? ' · <span style="color:var(--amber)">+' + s.lateMin + " мин</span>" : "") + "</span>" +
          "<b>" + esc(s.address) + "</b>" +
          '<span class="actbar__sub">' + esc(s.client) + " · " + esc(s.phone) + " · " + esc(s.win) + "</span>" +
          extra +
        "</div>" +
        '<div class="actbar__btns">' + actions + "</div>" +
      "</div>";
  }

  function renderAlerts() {
    const list = S.data.alerts || [];
    $("alertCount").textContent = list.length;
    $("alertCount").style.background = list.length ? "var(--amber)" : "var(--green)";

    if (!list.length) {
      $("alerts").innerHTML = '<div class="noalerts">Всё спокойно: рисков и потерь связи нет</div>';
      return;
    }
    $("alerts").innerHTML = list.map((a, i) =>
      '<button class="alert' + (a.level === "off" ? " alert--off" : a.level === "moved" ? " alert--moved" : "") +
      '" data-alert="' + i + '">' +
        "<b>" + esc(a.title) + "</b><span>" + esc(a.text) + "</span><em>" + esc(a.action) + " →</em>" +
      "</button>"
    ).join("");
  }

  function renderLog() {
    $("log").innerHTML = (S.data.events || []).map((e) =>
      "<li><time>" + clockPart(e.at) + "</time><p>" + esc(e.text) + "</p></li>"
    ).join("");
  }

  /* ------------------------------------------------------------------ */
  /* клиенты                                                            */
  /* ------------------------------------------------------------------ */

  async function loadClients() {
    try {
      const res = await api("/clients?q=" + encodeURIComponent(S.clientQ));
      S.clients = res.clients;
      $("clientCount").textContent = S.clients.length + " " + plural(S.clients.length, "клиент", "клиента", "клиентов");
      renderClientRows();

      if (!S.clientId || !S.clients.some((c) => c.id === S.clientId)) {
        S.clientId = S.clients[0] ? S.clients[0].id : null;
      }
      if (S.clientId) await loadClientDetail(S.clientId);
      else { S.clientDetail = null; renderClientDetail(); }
    } catch (err) {
      if (err.status !== 401) toast(err.message, true);
    }
  }

  function renderClientRows() {
    if (!S.clients.length) {
      $("clientRows").innerHTML =
        '<div class="empty"><b>Клиентов не нашли</b><p>' +
        (S.clientQ ? "Попробуйте другой запрос или добавьте нового клиента." : "Добавьте первого клиента — и сразу создайте заказ.") +
        "</p></div>";
      return;
    }

    $("clientRows").innerHTML = S.clients.map((c) =>
      '<button class="client-row' + (c.id === S.clientId ? " is-sel" : "") + '" data-client="' + c.id + '">' +
        '<span class="client-row__top"><b>' + esc(c.name) + "</b>" +
          '<span class="badge ' + (c.active ? "badge--risk" : "badge--ok") + '">' + c.orders + "</span></span>" +
        '<span class="client-row__sub">' + esc(c.phone) + " · " + esc(c.address) + "</span>" +
      "</button>"
    ).join("");
  }

  async function loadClientDetail(id) {
    try {
      S.clientDetail = await api("/clients/" + id);
      renderClientDetail();
    } catch (err) {
      if (err.status !== 401) toast(err.message, true);
      S.clientDetail = null;
      renderClientDetail();
    }
  }

  function renderClientDetail() {
    const host = $("clientDetail");
    if (!S.clientDetail) {
      host.innerHTML = '<div class="empty empty--lg"><b>Выберите клиента</b><p>Слева — список клиентов и поиск. Справа появятся адрес, заметка и история заказов.</p></div>';
      return;
    }

    const { client, orders } = S.clientDetail;
    const active = orders.filter((o) => o.status === "pending").length;

    const rows = orders.length
      ? orders.map((o) => {
          const st = o.status === "done"
            ? '<span class="st st--done">✓ ' + clockPart(o.doneAt) + "</span>"
            : o.status === "cancelled"
              ? '<span class="st st--cancel">отменена</span>'
              : '<span class="st st--wait">ожидает</span>';
          return '<div class="order-row">' +
            '<span class="order-row__n">' + o.seq + "</span>" +
            '<span class="order-row__main"><b>' + esc(o.winStart) + "–" + esc(o.winEnd) + " · " + esc(o.address) + "</b>" +
              "<small>маршрут " + o.courierRoute + " · " + esc(o.courierName) + "</small></span>" +
            '<span class="order-row__sum">' + money(o.amount) + "</span>" +
            st +
          "</div>";
        }).join("")
      : '<p class="muted">Заказов пока нет.</p>';

    host.innerHTML =
      '<div class="client-card">' +
        '<div class="client-card__head">' +
          "<div><h2>" + esc(client.name) + "</h2>" +
            '<div class="client-card__meta">' + esc(client.phone) +
              (client.createdAt ? " · в базе с " + datePart(client.createdAt) : "") + "</div></div>" +
          '<div class="client-card__acts">' +
            '<button class="btn" data-client-act="edit">Изменить</button>' +
            '<button class="btn btn--primary" data-client-act="order">Новый заказ</button>' +
          "</div>" +
        "</div>" +
        '<div class="client-card__grid">' +
          '<div><span class="mono">Адрес доставки</span><p>' + esc(client.address) + "</p></div>" +
          '<div><span class="mono">Заметка</span><p>' + (client.note ? esc(client.note) : "—") + "</p></div>" +
          '<div><span class="mono">Заказы</span><p>' + orders.length + " всего · " + active + " активных</p></div>" +
        "</div>" +
        '<h3 class="client-card__h3">История заказов</h3>' +
        '<div class="order-list">' + rows + "</div>" +
      "</div>";
  }

  /* ------------------------------------------------------------------ */
  /* действия смены                                                     */
  /* ------------------------------------------------------------------ */

  function selectCourier(id) {
    if (S.sel === id) return;
    S.sel = id;
    S.stop = null;
    renderCrew();
    renderHead();
    renderTable();
    renderActbar();
  }

  function selectStop(id) {
    S.stop = S.stop === id ? null : id;
    renderTable();
    renderActbar();
  }

  function focusAlert(index) {
    const a = (S.data.alerts || [])[index];
    if (!a) return;
    S.sel = a.courierId;
    S.stop = a.stopId || null;
    renderCrew();
    renderHead();
    renderTable();
    renderActbar();
    const row = a.stopId ? document.querySelector('tr[data-stop="' + a.stopId + '"]') : null;
    if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  async function handleAction(act) {
    const c = selected();
    if (!c) return;

    if (act === "call") {
      toast("В демо звонок не выполняется — в рабочей системе откроется телефония.");
      return;
    }
    if (act === "route-sheet") {
      window.open("/documents/route-sheet/" + c.id, "_blank");
      return;
    }
    if (act === "sms-crew") {
      await mutate(() => api("/couriers/" + c.id + "/sms", { method: "POST" }), "SMS курьеру отправлено.");
      return;
    }

    const s = S.stop ? stopById(S.stop) : null;
    if (!s) return;

    if (act === "access") {
      $("acLead").innerHTML = "Курьер <b>" + esc(c.name) + "</b> · маршрут " + c.route;
      $("acPhone").textContent = c.phone;
      $("acPin").textContent = "задан";
      $("acPin").classList.remove("is-new");
      $("acReset").dataset.courier = c.id;
      $("dlgAccess").showModal();
      return;
    }
    if (act === "invoice") {
      window.open("/documents/invoice/" + s.id, "_blank");
      return;
    }
    if (act === "photo") {
      if (s.report && s.report.photo) openPhoto(s);
      return;
    }
    if (act === "transfer") return openTransfer(s);
    if (act === "addr") return openAddr(s);
    if (act === "sms-client") {
      await mutate(() => api("/stops/" + s.id + "/sms", { method: "POST" }), "Клиент предупреждён: SMS в очереди.");
      return;
    }
    if (act === "cancel-stop") {
      S.cancelStopId = s.id;
      $("cnLead").innerHTML = "Точка <b>" + s.seq + "</b> · " + esc(s.address) + " · " + esc(s.client);
      $("dlgCancel").showModal();
    }
  }

  function openTransfer(s) {
    const c = selected();
    $("trLead").innerHTML = "Точка <b>" + s.seq + "</b> · " + esc(s.address) + " · " + esc(s.win);

    const others = couriers().filter((o) => o.id !== c.id);
    const firstEnabled = others.find((o) => o.state !== "done") || others[0];

    $("trList").innerHTML = others.map((o) => {
      const free = o.total - o.done;
      let cap = "свободно " + free + " " + plural(free, "точка", "точки", "точек");
      if (o.state === "off") cap = "офлайн · получит при синхронизации";
      const closed = o.state === "done";
      if (closed) cap = "смена закрыта";

      return '<label' + (closed ? ' style="opacity:.5"' : "") + ">" +
        '<input type="radio" name="to" value="' + o.id + '"' +
          (o === firstEnabled ? " checked" : "") + (closed ? " disabled" : "") + ">" +
        '<span class="pk"><b>' + esc(o.name) + "</b><small>маршрут " + o.route + " · " + esc(o.area) + "</small></span>" +
        '<span class="cap">' + cap + "</span>" +
      "</label>";
    }).join("");

    $("dlgTransfer").showModal();
    const checked = document.querySelector("#trList input:checked");
    if (checked) checked.focus();
  }

  function openPhoto(s) {
    const r = s.report;
    if (!r || !r.photo) return;
    $("phImg").src = r.photo;
    $("phLead").innerHTML = "Точка <b>" + s.seq + "</b> · " + esc(s.address) + "<br>" +
      esc(REASON_LABEL[r.reason] || r.reason) + " · " + clockPart(r.at) +
      (r.comment ? "<br>" + esc(r.comment) : "");
    $("phInvoice").onclick = () => window.open("/documents/invoice/" + s.id, "_blank");
    $("dlgPhoto").showModal();
  }

  function openAddr(s) {    $("adLead").innerHTML = "Точка <b>" + s.seq + "</b> · " + esc(s.client) + " · курьер " + esc(selected().name);
    $("adInput").value = s.address;
    $("dlgAddr").showModal();
    $("adInput").focus();
    $("adInput").select();
  }

  /* ------------------------------------------------------------------ */
  /* диалоги клиентов                                                   */
  /* ------------------------------------------------------------------ */

  function openClientForm(client) {
    S.editingClient = client || null;
    $("clTitle").textContent = client ? "Клиент" : "Новый клиент";
    $("clientSubmit").textContent = client ? "Сохранить" : "Добавить клиента";
    $("cName").value = client ? client.name : "";
    $("cPhone").value = client ? client.phone : "";
    $("cAddress").value = client ? client.address : "";
    $("cNote").value = client && client.note ? client.note : "";
    $("clientErr").textContent = "";
    $("dlgClient").showModal();
    setTimeout(() => $("cName").focus(), 40);
  }

  $("clientForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      name: $("cName").value.trim(),
      phone: $("cPhone").value.trim(),
      address: $("cAddress").value.trim(),
      note: $("cNote").value.trim()
    };
    if (!payload.name || !payload.phone || !payload.address) {
      $("clientErr").textContent = "Заполните имя, телефон и адрес";
      return;
    }

    const editing = S.editingClient;
    $("clientSubmit").disabled = true;
    try {
      if (editing) {
        await api("/clients/" + editing.id, { method: "PATCH", body: payload });
      } else {
        const res = await api("/clients", { method: "POST", body: payload });
        S.clientId = res.clientId;
      }
      $("dlgClient").close();
      toast(editing ? "Клиент обновлён." : "Клиент добавлен.");
      await loadClients();
      await load(false);
    } catch (err) {
      $("clientErr").textContent = err.message;
    } finally {
      $("clientSubmit").disabled = false;
    }
  });

  function openOrderForm(client) {
    S.orderClient = client;
    $("orderClient").innerHTML = "<b>" + esc(client.name) + "</b> · " + esc(client.phone);
    $("oAddress").value = client.address || "";
    $("oAmount").value = "";
    $("oPayment").value = "cash";
    $("orderErr").textContent = "";

    const free = couriers().filter((c) => c.state !== "done");
    $("oCourier").innerHTML = free.map((c) =>
      '<option value="' + c.id + '">' + esc(c.name) + " · маршрут " + c.route + " · " + c.pending + " в работе</option>"
    ).join("");

    const windows = S.data.windows || [];
    $("oWindow").innerHTML = windows.map((w) =>
      '<option value="' + w.label + '">' + w.label + "</option>"
    ).join("");

    if (windows.length) {
      const a = Date.parse(S.data.shift.startsAt);
      const b = Date.parse(S.data.shift.endsAt);
      const pct = Math.min(0.999, Math.max(0, (Date.now() - a) / (b - a)));
      $("oWindow").value = windows[Math.min(windows.length - 1, Math.floor(pct * windows.length))].label;
    }
    const least = free.slice().sort((x, y) => x.pending - y.pending)[0];
    if (least) $("oCourier").value = least.id;

    $("dlgOrder").showModal();
    setTimeout(() => $("oAmount").focus(), 40);
  }

  $("orderForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!S.orderClient) return;
    const body = {
      client_id: S.orderClient.id,
      courier_id: $("oCourier").value,
      address: $("oAddress").value.trim(),
      amount: Number($("oAmount").value || 0),
      payment: $("oPayment").value,
      window: $("oWindow").value
    };
    if (!body.address) {
      $("orderErr").textContent = "Укажите адрес доставки";
      return;
    }

    $("orderSubmit").disabled = true;
    try {
      const res = await api("/stops", { method: "POST", body });
      apply(res.state);
      $("dlgOrder").close();
      setView("shift");
      S.sel = res.courierId;
      S.stop = res.stopId;
      renderShift();
      toast("Заказ создан: " + S.orderClient.name + ". Добавлен в маршрут.");
      const row = document.querySelector('tr[data-stop="' + res.stopId + '"]');
      if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
    } catch (err) {
      $("orderErr").textContent = err.message;
    } finally {
      $("orderSubmit").disabled = false;
    }
  });

  /* ------------------------------------------------------------------ */
  /* делегирование событий                                              */
  /* ------------------------------------------------------------------ */

  document.addEventListener("click", async (e) => {
    const chip = e.target.closest("[data-filter]");
    if (chip) {
      S.filter = chip.dataset.filter;
      document.querySelectorAll("#chips .chip").forEach((x) => x.setAttribute("aria-pressed", x === chip));
      renderCrew();
      return;
    }

    if (e.target.id === "clearSearch") {
      S.q = ""; $("q").value = ""; renderCrew();
      return;
    }

    if (e.target.closest("[data-goto-clients]")) { setView("clients"); return; }

    const crewBtn = e.target.closest("[data-crew]");
    if (crewBtn) { selectCourier(crewBtn.dataset.crew); return; }

    const row = e.target.closest("tr[data-stop]");
    if (row) { selectStop(Number(row.dataset.stop)); return; }

    const alertBtn = e.target.closest("[data-alert]");
    if (alertBtn) { focusAlert(Number(alertBtn.dataset.alert)); return; }

    const clientBtn = e.target.closest("[data-client]");
    if (clientBtn) {
      S.clientId = Number(clientBtn.dataset.client);
      renderClientRows();
      await loadClientDetail(S.clientId);
      return;
    }

    const clientAct = e.target.closest("[data-client-act]");
    if (clientAct && S.clientDetail) {
      if (clientAct.dataset.clientAct === "edit") openClientForm(S.clientDetail.client);
      else openOrderForm(S.clientDetail.client);
      return;
    }

    const closeBtn = e.target.closest("[data-close]");
    if (closeBtn) { closeBtn.closest("dialog").close(); return; }

    const actBtn = e.target.closest("[data-act]");
    if (actBtn && !S.busy) { await handleAction(actBtn.dataset.act); }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenu();
    if (e.key !== "Enter" && e.key !== " ") return;
    const row = e.target.closest && e.target.closest("tr[data-stop]");
    if (row) { e.preventDefault(); selectStop(Number(row.dataset.stop)); }
  });

  $("q").addEventListener("input", (e) => {
    S.q = e.target.value.trim();
    renderCrew();
  });

  let clientTimer;
  $("clientQ").addEventListener("input", (e) => {
    S.clientQ = e.target.value.trim();
    clearTimeout(clientTimer);
    clientTimer = setTimeout(() => loadClients(), 250);
  });

  $("btnNewClient").addEventListener("click", () => openClientForm(null));

  $("trSubmit").addEventListener("click", async () => {
    const s = S.stop ? stopById(S.stop) : null;
    const to = document.querySelector("#trList input:checked");
    if (!s || !to) return;
    const ok = await mutate(
      () => api("/stops/" + s.id + "/transfer", { method: "POST", body: { courier_id: to.value } }),
      "Точка передана. Курьер получит карточку изменения."
    );
    if (ok) {
      $("dlgTransfer").close();
      S.stop = null;
      renderTable();
      renderActbar();
    }
  });

  $("adSubmit").addEventListener("click", async () => {
    const s = S.stop ? stopById(S.stop) : null;
    const value = $("adInput").value.trim();
    if (!s) return;
    if (value.length < 4) { toast("Адрес слишком короткий — укажите улицу и дом.", true); return; }

    const ok = await mutate(
      () => api("/stops/" + s.id, { method: "PATCH", body: { address: value } }),
      "Адрес обновлён. Курьер увидит старый и новый адрес рядом."
    );
    if (ok) $("dlgAddr").close();
  });

  $("adInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("adSubmit").click(); }
  });

  $("cnSubmit").addEventListener("click", async () => {
    if (!S.cancelStopId) return;
    const ok = await mutate(
      () => api("/stops/" + S.cancelStopId + "/cancel", { method: "POST" }),
      "Доставка отменена."
    );
    if (ok) $("dlgCancel").close();
  });

  $("acReset").addEventListener("click", async () => {
    const id = $("acReset").dataset.courier;
    if (!id) return;
    try {
      const res = await api("/couriers/" + id + "/pin", { method: "POST" });
      $("acPin").textContent = res.pin;
      $("acPin").classList.add("is-new");
      toast("Новый PIN: " + res.pin + ". Передайте его курьеру.");
    } catch (err) {
      toast(err.message, true);
    }
  });

  if ($("btnRefresh")) $("btnRefresh").addEventListener("click", () => load(true));
  $("bannerRetry").addEventListener("click", () => load(true));

  $("btnHelp").addEventListener("click", () => { closeMenu(); $("dlgHelp").showModal(); });

  $("btnDemoReset").addEventListener("click", () => {
    $("dlgHelp").close();
    $("dlgReset").showModal();
  });

  $("resetConfirm").addEventListener("click", async () => {
    const ok = await mutate(
      () => api("/admin/reset", { method: "POST" }),
      "Смена пересоздана из демонстрационного набора."
    );
    if (ok) {
      $("dlgReset").close();
      S.sel = defaultCourier(S.data);
      S.stop = null;
      S.clientId = null;
      S.clientDetail = null;
      renderShift();
      if (S.view === "clients") loadClients();
    }
  });

  $("hintClose").addEventListener("click", () => {
    $("hintbar").hidden = true;
    try { localStorage.setItem("svoe_hint", "off"); } catch { /* приватный режим */ }
  });

  try {
    if (localStorage.getItem("svoe_hint") === "off") $("hintbar").hidden = true;
  } catch { /* приватный режим */ }

  /* автообновление смены */
  setInterval(() => {
    if (S.view !== "shift" || S.busy || document.hidden || document.querySelector("dialog[open]")) return;
    load(false);
  }, 20000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && S.view === "shift") load(false);
  });

  /* старт */
  (async function start() {
    setApi("wait");
    await boot();
  })();
})();
