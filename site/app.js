import { Mission } from "./mission.js";

const $ = (id) => document.getElementById(id);
const canvas = $("map");
const ctx = canvas.getContext("2d");
const statuses = {
  queued: "В очереди", accepted: "Принято бортом", rejected: "Отказ борта",
  stored: "Кадр на борту", transferring: "Идёт передача", received: "Кадр получен",
};
let orbit;
let land;
let snapshot;
let mission;
let busy = false;

const num = (value, digits = 1) => value.toLocaleString("ru-RU", {
  minimumFractionDigits: digits, maximumFractionDigits: digits,
});
const time = (stamp) => (typeof stamp === "number" ? new Date(stamp * 1000).toISOString() : stamp)
  .replace("T", " ").slice(0, 19);
const shortTime = (stamp) => time(stamp).slice(11);
const size = (bytes) => num(bytes / 1024) + " КиБ";

function readouts(id, rows) {
  $(id).replaceChildren(...rows.map(([label, value]) => {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = label;
    dd.textContent = value;
    row.append(dt, dd);
    return row;
  }));
}

function paintMap() {
  const { width, height } = canvas;
  const x = (lon) => (lon + 28) / 145 * width;
  const y = (lat) => (72 - lat) / 69 * height;
  ctx.fillStyle = "#d6e0de";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#e9e4d3";
  ctx.strokeStyle = "#adb6aa";
  ctx.lineWidth = 1;
  for (const feature of land.features) {
    const polygons = feature.geometry.type === "Polygon" ? [feature.geometry.coordinates] : feature.geometry.coordinates;
    for (const polygon of polygons) {
      ctx.beginPath();
      for (const ring of polygon) {
        ring.forEach(([lon, lat], index) => {
          if (index === 0) ctx.moveTo(x(lon), y(lat));
          else ctx.lineTo(x(lon), y(lat));
        });
        ctx.closePath();
      }
      ctx.fill("evenodd");
      ctx.stroke();
    }
  }
  ctx.font = "13px Consolas, monospace";
  ctx.fillStyle = "#546667";
  ctx.strokeStyle = "#a9b5b0";
  for (let lon = -20; lon <= 110; lon += 10) {
    ctx.beginPath();
    ctx.moveTo(x(lon), 0);
    ctx.lineTo(x(lon), height);
    ctx.stroke();
    ctx.fillText(lon + "°", x(lon) + 4, height - 8);
  }
  for (let lat = 10; lat < 70; lat += 10) {
    ctx.beginPath();
    ctx.moveTo(0, y(lat));
    ctx.lineTo(width, y(lat));
    ctx.stroke();
    ctx.fillText(lat + "°", 6, y(lat) - 5);
  }

  const centre = orbit.events.capture;
  const track = orbit.samples.filter((row) => Math.abs(row[0] - centre) < 950);
  ctx.strokeStyle = "#146367";
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  for (const [index, [, lat, lon]] of track.entries()) {
    if (!index || Math.abs(lon - track[index - 1][2]) > 180) ctx.moveTo(x(lon), y(lat));
    else ctx.lineTo(x(lon), y(lat));
  }
  ctx.stroke();

  function mark(lat, lon, label, color, dx, dy) {
    const [px, py] = [x(lon), y(lat)];
    if (px < 0 || px > width || py < 0 || py > height) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(px, py, 5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.moveTo(px, py);
    ctx.lineTo(px + dx, py + dy);
    ctx.stroke();
    ctx.font = "bold 15px Segoe UI";
    const w = ctx.measureText(label).width;
    const tx = Math.max(2, Math.min(width - w - 12, px + dx + (dx < 0 ? -w - 5 : 6)));
    ctx.fillStyle = "#f7f5ee";
    ctx.fillRect(tx - 3, py + dy - 14, w + 7, 19);
    ctx.fillStyle = color;
    ctx.fillText(label, tx, py + dy);
  }
  mark(orbit.station.lat, orbit.station.lon, "Наземная станция", "#273638", -23, -29);
  mark(orbit.target.lat, orbit.target.lon, "Участок съёмки", "#8d4a25", 27, 24);
  mark(snapshot.point[1], snapshot.point[2], "МКА · прогноз", "#146367", 24, -23);
}

function render() {
  const s = snapshot;
  const t = s.task;
  $("clock").textContent = time(s.now);
  $("scenario").value = s.scenario;
  $("scenario").disabled = !!t || s.time !== orbit.start || busy;
  $("reset").disabled = busy;
  $("next").disabled = busy || !s.next;
  $("next-label").textContent = s.next ? s.next.label + " · " + time(s.next.time) : "Прогон завершён";
  $("next").textContent = s.next?.action === "attitude_sample" ? "Следующий отсчёт · 1 с" : "Следующее событие";
  $("submit").disabled = !!t || busy || s.time >= orbit.passes[0].end;
  $("task-name").readOnly = !!t;
  if (t) $("task-name").value = t.name;
  $("task-status").textContent = t ? statuses[t.status] : "Черновик";
  $("task-status").classList.toggle("warn", t?.status === "rejected");
  $("contact").textContent = s.contact ? "Канал открыт" : s.visible ? "Виден · канал закрыт" : "Вне зоны";
  $("contact").classList.toggle("warn", !s.contact);
  $("epoch").textContent = "Учебная трасса по TLE " + orbit.reference.name + ", эпоха " +
    time(orbit.reference.epoch) + " UTC. Показан участок трассы во время съёмки.";
  readouts("coordinates", [
    ["Широта", num(s.point[1], 3) + "°"], ["Долгота", num(s.point[2], 3) + "°"],
    ["Высота", num(s.point[3]) + " км"], ["Азимут", num(s.point[5]) + "°"],
    ["Угол места", num(s.point[4]) + "°"],
  ]);
  $("packet").textContent = s.telemetry.packet?.at
    ? "Пакет " + shortTime(s.telemetry.packet.at) + " UTC · " +
      (s.telemetry.packet.stale ? "устарело" : "(" + s.telemetry.packet.age + " с назад)") +
      (s.contact ? "" : " · последние полученные данные")
    : "Ожидание первого пакета";
  readouts("telemetry", s.telemetry.at ? [
    ["Заряд батареи", s.telemetry.battery + " %"], ["Температура камеры", s.telemetry.temperature + " °C"],
    ["Свободная память на момент проверки", size(s.telemetry.memory)],
  ] : []);
  readouts("conditions", [
    ["Центр участка", num(orbit.target.lat, 2) + "° / " + num(orbit.target.lon, 2) + "°"],
    ["Расстояние до трассы + радиус участка", num(orbit.target.distance) + " + " + orbit.target.radius + " км"],
    ["Радиус полосы обзора модели", orbit.target.footprint + " км"],
    ["Высота Солнца", num(orbit.target.sun) + "°"],
    ["Облачность до съёмки", "Неизвестна"],
    ["Мин. заряд модели", s.telemetry.minimumBattery + " %"],
    ["Допуск съёмки от надира", "±" + num(s.attitude.shootLimit) + "°"],
  ]);
  const schedule = [orbit.steps[0], orbit.steps[1], orbit.steps[2], orbit.steps[5]];
  $("timeline").replaceChildren(...schedule.map(({ label, time: stamp }) => {
    const item = document.createElement("li");
    item.className = stamp === s.time ? "current" : stamp < s.time ? "past" : "";
    const text = document.createElement("span");
    const at = document.createElement("time");
    text.textContent = label;
    at.textContent = time(stamp).slice(5);
    item.append(text, at);
    return item;
  }));
  $("feedback").textContent = t?.reason || "Задание выполняется по расписанию миссии.";
  $("log").replaceChildren(...s.log.map((entry) => {
    const item = document.createElement("li");
    const at = document.createElement("time");
    at.textContent = shortTime(entry.at);
    item.append(at, document.createTextNode(entry.message));
    return item;
  }));
  $("progress").max = t?.total || 1;
  $("progress").value = t?.received || 0;
  $("progress-value").textContent = t ? size(t.received) + " / " + size(t.total) : "Ожидание";
  const received = t?.status === "received";
  $("product").hidden = !received;
  $("empty-product").hidden = received;
  if (received) {
    if (!$("scene").hasAttribute("src")) $("scene").src = "./scene.jpg";
    const area = orbit.target;
    const latRadius = area.radius / 111.2;
    const lonRadius = latRadius / Math.cos(area.lat * Math.PI / 180);
    // The WMS image is a north-up geographic crop. Match its requested extent.
    const [west, south, east, north] = [38.25, 44.36, 40.36, 45.68];
    Object.assign($("scene-area").style, {
      left: (area.lon - lonRadius - west) / (east - west) * 100 + "%",
      top: (north - area.lat - latRadius) / (north - south) * 100 + "%",
      width: 2 * lonRadius / (east - west) * 100 + "%",
      height: 2 * latRadius / (north - south) * 100 + "%",
    });
    $("quality").value = t.quality;
    $("quality").disabled = busy;
    readouts("product-meta", [["Задание", t.id], ["Съёмка по сценарию", time(t.acquired_at)],
      ["Приём по сценарию", time(t.received_at)], ["Размер файла", size(t.total)]]);
  } else {
    $("scene").removeAttribute("src");
    $("empty-product").textContent = t && ["stored", "transferring"].includes(t.status)
      ? "Файл на борту · оценка полной передачи " + Math.ceil(t.total / s.rate) + " с"
      : "Здесь появится кадр после полного приёма файла.";
  }
  renderAttitude(s);
  paintMap();
}

function renderAttitude(s) {
  const { sample, history, tolerance, limit } = s.attitude;
  const command = sample?.command;
  $("send-angle").disabled = busy || !s.contact;
  $("angle").min = -limit;
  $("angle").max = limit;
  $("attitude-status").textContent = command
    ? command.id + (command.status === "moving" ? " · поворот" : " · удержание")
    : sample ? "Команд ещё нет" : "Ожидание сеанса";
  $("attitude-status").classList.toggle("warn", !s.contact);
  $("attitude-help").textContent = s.contact
    ? (command?.status === "moving" ? "Перейдите к следующему отсчёту, чтобы получить телеметрию."
      : "Для съёмки верните аппарат к надиру: уставка 0°.")
    : "Передача доступна в открытом сеансе. Показаны последние принятые данные.";
  readouts("attitude-readouts", [
    ["Заданный угол", sample ? num(sample.target) + "°" : "—"],
    ["Фактический угол", sample ? num(sample.angle, 2) + "°" : "—"],
    ["Ошибка наведения", sample ? num(sample.error, 2) + "°" : "—"],
    ["Допуск удержания", "±" + num(tolerance) + "°"],
    ["Пакет ориентации", sample ? shortTime(sample.time) + " UTC" : "—"],
  ]);
  paintAttitude(history, limit);
}

function paintAttitude(history, limit) {
  const chart = $("attitude-chart");
  const pen = chart.getContext("2d");
  const { width, height } = chart;
  const left = 61;
  const right = width - 18;
  const axisTop = 17;
  const axisBottom = height - 33;
  const y = (angle) => axisTop + (limit - angle) / (2 * limit) * (axisBottom - axisTop);
  const last = history.at(-1)?.time;
  const points = history.filter((p) => p.time >= last - 45);
  const start = points[0]?.time ?? 0;
  const span = Math.max(12, (last ?? start) - start);
  const x = (time) => left + (time - start) / span * (right - left);
  pen.fillStyle = "#eeece2";
  pen.fillRect(0, 0, width, height);
  pen.font = "16px Consolas, monospace";
  for (const v of [-25, -15, 0, 15, 25]) {
    pen.strokeStyle = v === 0 ? "#889590" : "#c9c7bc";
    pen.lineWidth = 1;
    pen.beginPath();
    pen.moveTo(left, y(v));
    pen.lineTo(right, y(v));
    pen.stroke();
    pen.fillStyle = "#575e59";
    pen.fillText(v + "°", 9, y(v) + 5);
  }
  for (let second = 0; second <= span; second += (span > 24 ? 10 : 4)) {
    const label = second + " с";
    pen.fillText(label, Math.min(x(start + second), width - pen.measureText(label).width - 4), height - 10);
  }
  if (!points.length) {
    pen.fillText("Ожидание телеметрии", left + 18, y(0) - 12);
    return;
  }
  for (const [key, color, dashed] of [["target", "#97542b", true], ["angle", "#146367", false]]) {
    pen.strokeStyle = color;
    pen.fillStyle = color;
    pen.lineWidth = 3;
    pen.setLineDash(dashed ? [8, 6] : []);
    pen.beginPath();
    points.forEach((point, index) => {
      const previous = points[index - 1];
      if (!previous || point.time - previous.time > 2) pen.moveTo(x(point.time), y(point[key]));
      else {
        if (dashed) pen.lineTo(x(point.time), y(previous[key]));
        pen.lineTo(x(point.time), y(point[key]));
      }
    });
    pen.stroke();
    pen.setLineDash([]);
    if (!dashed) {
      for (const point of points) {
        pen.beginPath();
        pen.arc(x(point.time), y(point[key]), 3, 0, 2 * Math.PI);
        pen.fill();
      }
    }
  }
}

async function load(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error("Не загрузились данные стенда");
  return response.json();
}

function action(name, value) {
  if (busy || !snapshot) return;
  busy = true;
  $("error").textContent = "";
  render();
  try {
    snapshot = mission.action(name, value);
  } catch (error) {
    $("error").textContent = error.message || "Ошибка обращения к серверу";
  } finally {
    busy = false;
    render();
  }
}

$("scenario").addEventListener("change", (event) => action("scenario", event.target.value));
$("next").addEventListener("click", () => action("next", snapshot.next.time));
$("reset").addEventListener("click", () => action("reset"));
$("quality").addEventListener("change", (event) => action("quality", event.target.value));
$("task-form").addEventListener("submit", (event) => {
  event.preventDefault();
  action("submit", $("task-name").value);
});
$("attitude-form").addEventListener("submit", (event) => {
  event.preventDefault();
  action("attitude", $("angle").valueAsNumber);
});

Promise.all([load("./orbit.json"), load("./land.json")])
  .then(([model, geometry]) => {
    orbit = model;
    land = geometry;
    mission = new Mission(model);
    snapshot = mission.state();
    render();
  })
  .catch((error) => { $("error").textContent = "Не удалось открыть пульт: " + error.message; });
