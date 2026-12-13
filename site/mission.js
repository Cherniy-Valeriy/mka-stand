import { buildTc, buildTm, crc16, hexstr,
  STATUS_IDLE, STATUS_MOVING, STATUS_HELD, TC_LEN, TM_LEN } from "./protocol.js";

const RATE = 2400;
const BATTERY_MIN = 30;
const MEMORY = 512 * 1024;
const SHOOT_ANGLE = 1;
const ANGLE_LIMIT = 25;
const TOLERANCE = 0.5;
const ACK_DELAY = 1;
const ACK_TIMEOUT = 3;
const TM_CADENCE = 5;
const TM_STALE = 30;

const utc = (seconds) => new Date(seconds * 1000).toISOString();
const pad3 = (n) => String(n).padStart(3, "0");
const signed2 = (v) => (v >= 0 ? "+" : "") + v.toFixed(2);
const fixed2 = (v) => v.toFixed(2);
const hex4 = (v) => v.toString(16).toUpperCase().padStart(4, "0");

export class Mission {
  constructor(orbit) {
    this.orbit = orbit;
    this.events = orbit.events;
    this.reset();
  }

  reset() {
    this.now = this.orbit.start;
    this.scenario = "normal";
    this.task = null;
    this.log = [];
    this.angle = this.target = this.sequence = 0;
    this.command = this.sample = null;
    this.history = [];
    this.tcSequence = 0;
    this.tmSequence = 0;
    this.lastTmTime = null;
    this.pendingAck = null;
  }

  record(message, at = this.now) {
    this.log.unshift({ at: utc(at), message });
  }

  window(at = this.now) {
    return this.orbit.passes.find((w) => w.start <= at && at < w.end);
  }

  contact(at = this.now) {
    const window = this.window(at);
    return Boolean(window && window !== this.orbit.passes[1] && !(
      this.scenario === "interrupted" && window.start === this.events.download && at >= window.start + 12
    ));
  }

  battery() {
    return this.scenario === "low_power" ? 19 : 78;
  }

  sampleAttitude(at, forceTm = false) {
    if (!this.contact(at)) return;
    const round = (angle) => Math.round(angle * 100) / 100;
    this.sample = { time: at, angle: round(this.angle), target: this.target,
      error: round(this.target - this.angle), command: this.command && { ...this.command } };
    if (this.history.at(-1)?.time === at) this.history.pop();
    this.history.push(this.sample);
    this.emitTm(at, forceTm);
  }

  emitTm(at, force = false) {
    if (this.lastTmTime === at) return; // защита от двойного сэмпла на одном отсчёте
    if (!force && this.lastTmTime != null && at - this.lastTmTime < TM_CADENCE) return; // каданс
    this.lastTmTime = at;
    const status = !this.command ? STATUS_IDLE
      : this.command.status === "moving" ? STATUS_MOVING : STATUS_HELD;
    const label = status === STATUS_IDLE ? "ОЖИДАНИЕ" : status === STATUS_MOVING ? "ПОВОРОТ" : "УДЕРЖАНИЕ";
    this.tmSequence++;
    const frame = buildTm(this.tmSequence, at, this.sample.angle, this.sample.target, status, this.battery());
    this.record(`TM-${pad3(this.tmSequence)} ← борт: угол ${fixed2(this.sample.angle)}° · ` +
      `уставка ${fixed2(this.sample.target)}° · статус ${label} · ${TM_LEN} Б · ` +
      `CRC OK (0x${hex4(crc16(frame.slice(0, -2)))})`, at);
    this.record(`TM-${pad3(this.tmSequence)} HEX: ${hexstr(frame)}`, at);
  }

  settleAck(at) {
    if (!this.pendingAck) return;
    const pending = this.pendingAck;
    if (this.scenario === "no_ack") {
      if (at >= pending.sentAt + ACK_TIMEOUT) {
        this.record(`TC-${pad3(pending.tc)}: ответ не получен за ${ACK_TIMEOUT} с — сверьте телеметрию`,
          pending.sentAt + ACK_TIMEOUT);
        this.pendingAck = null;
      }
      return;
    }
    if (at >= pending.sentAt + ACK_DELAY) {
      this.record(`ACK TC-${pad3(pending.tc)}: борт подтвердил приём`, pending.sentAt + ACK_DELAY);
      this.pendingAck = null;
    }
  }

  setAttitude(value) {
    if (!this.contact()) throw new Error("Команда доступна в открытом сеансе связи");
    if (this.lastTmTime != null && (this.now - this.lastTmTime) > TM_STALE)
      throw new Error("Телеметрия устарела — сверьте состояние борта перед командой");
    if (this.battery() < BATTERY_MIN) throw new Error("Борт отклонил поворот: недостаточный заряд батареи");
    if (!Number.isFinite(value) || Math.abs(value) > ANGLE_LIMIT) throw new Error("Допустимый угол: от −25° до +25°");
    this.tcSequence++;
    const frame = buildTc(this.tcSequence, this.now, value);
    this.record(`TC-${pad3(this.tcSequence)} → борт: SET_ATTITUDE ${signed2(value)}° · ${TC_LEN} Б · ` +
      `CRC OK (0x${hex4(crc16(frame.slice(0, -2)))})`);
    this.record(`TC-${pad3(this.tcSequence)} HEX: ${hexstr(frame)}`);
    this.target = value;
    this.command = {
      id: "ADCS-" + String(++this.sequence).padStart(3, "0"),
      status: Math.abs(value - this.angle) <= TOLERANCE ? "held" : "moving",
    };
    this.pendingAck = { tc: this.tcSequence, sentAt: this.now };
    if (this.command.status === "held") this.record(this.command.id + ": фактический угол уже в допуске");
    // Сбросить страж дедупликации, чтобы TM кадра команды появился сразу после команды.
    this.lastTmTime = null;
    this.sampleAttitude(this.now);
  }

  advanceAttitude(until) {
    for (let at = this.now + 1; at <= until && this.command?.status === "moving"; at++) {
      const error = this.target - this.angle;
      this.angle += Math.sign(error) * Math.min(4, Math.abs(error) * 0.45);
      if (Math.abs(this.target - this.angle) <= TOLERANCE) {
        this.command.status = "held";
        this.record(this.command.id + ": угол достигнут, удержание", at);
      }
      this.sampleAttitude(at);
    }
  }

  submit(name) {
    if (this.task) throw new Error("Задание уже создано. Начните новый прогон.");
    if (typeof name !== "string" || !name.trim() || name.trim().length > 80) {
      throw new Error("Введите название задания длиной от 1 до 80 символов");
    }
    if (this.now >= this.orbit.passes[0].end) throw new Error("Сеанс загрузки прошёл. Начните новый прогон.");
    this.task = {
      id: "OBS-001", name: name.trim(), status: "queued", total: this.orbit.sceneBytes,
      received: 0, quality: "", acquired_at: null, received_at: null, reason: "",
    };
    this.record("OBS-001 поставлено в очередь на сеанс загрузки");
    if (this.now >= this.events.upload) this.upload();
  }

  upload() {
    if (this.task?.status === "queued" && this.contact()) {
      this.task.status = "accepted";
      this.record("Борт принял OBS-001 и сохранил расписание съёмки");
    }
  }

  capture() {
    if (this.task?.status !== "accepted") return;
    let reason = "";
    if (this.battery() < BATTERY_MIN) reason = "Недостаточный заряд батареи";
    else if (this.task.total > MEMORY) reason = "Недостаточно памяти";
    else if (Math.abs(this.angle) > SHOOT_ANGLE || this.command?.status === "moving") {
      reason = "Камера вне допуска наведения на надир";
    }
    if (reason) {
      Object.assign(this.task, { status: "rejected", reason });
      this.record("OBS-001 отклонено бортом: " + reason.toLowerCase());
    } else {
      Object.assign(this.task, { status: "stored", acquired_at: utc(this.now) });
      this.record("OBS-001 выполнено автономно. Кадр сохранён в памяти борта");
    }
  }

  transfer(until) {
    if (!["stored", "transferring"].includes(this.task?.status)) return;
    for (const window of this.orbit.passes) {
      if (window.start < this.events.download) continue;
      const start = Math.max(this.now, window.start);
      let end = Math.min(until, window.end);
      if (this.scenario === "interrupted" && window.start === this.events.download) {
        end = Math.min(end, window.start + 12);
      }
      if (end <= start) continue;
      const duration = Math.ceil((this.task.total - this.task.received) / RATE);
      if (end - start >= duration) {
        Object.assign(this.task, { status: "received", received: this.task.total,
          received_at: utc(start + duration) });
        this.record("Кадр OBS-001 полностью принят и доступен оператору", start + duration);
        return;
      }
      this.task.received += (end - start) * RATE;
      this.task.status = "transferring";
    }
  }

  nextStep() {
    const next = this.orbit.steps.find((step) => step.time > this.now);
    if (this.command?.status === "moving" && this.contact() && (!next || this.now + 1 < next.time)) {
      return { time: this.now + 1, action: "attitude_sample", label: "Следующий отсчёт ориентации" };
    }
    return next;
  }

  advance(expected) {
    const next = this.nextStep();
    if (!next) throw new Error("Сценарий завершён");
    if (expected !== undefined && next.time !== expected) throw new Error("Расписание изменилось");
    this.advanceAttitude(next.time);
    this.transfer(next.time);
    this.now = next.time;
    this.sampleAttitude(this.now, next.action !== "attitude_sample");
    this.settleAck(this.now);
    if (next.action === "upload") this.upload();
    if (next.action === "capture") this.capture();
    if (["stored", "transferring"].includes(this.task?.status)) {
      if (next.action === "download") this.record("Открыт сеанс выгрузки кадра");
      if (next.action === "outage" && this.scenario === "interrupted") {
        this.task.status = "stored";
        this.record("Канал прерван. Принятая часть сохранена до следующего сеанса");
      }
    }
  }

  action(action, value) {
    switch (action) {
      case "reset": this.reset(); break;
      case "submit": this.submit(value); break;
      case "next": this.advance(value); break;
      case "attitude": this.setAttitude(value); break;
      case "scenario":
        if (this.task || this.now !== this.orbit.start) throw new Error("Выберите сценарий до начала прогона");
        if (!["normal", "low_power", "interrupted", "no_ack"].includes(value)) throw new Error("Неизвестный сценарий");
        this.scenario = value;
        break;
      case "quality":
        if (this.task?.status !== "received") throw new Error("Оценка доступна после получения кадра");
        if (!["clear", "partial", "unusable"].includes(value)) throw new Error("Укажите пригодность кадра");
        this.task.quality = value;
        this.record("Оператор сохранил оценку пригодности кадра");
        break;
      default: throw new Error("Неизвестное действие");
    }
    return this.state();
  }

  state() {
    const point = this.orbit.samples.reduce((a, b) => Math.abs(a[0] - this.now) <= Math.abs(b[0] - this.now) ? a : b);
    const window = this.window();
    const latest = this.orbit.passes.findLast((w, index) => index !== 1 && w.start <= this.now);
    let sampled = latest && Math.min(this.now, latest.end - 1);
    if (latest?.start === this.events.download && this.scenario === "interrupted") {
      sampled = Math.min(sampled, latest.start + 11);
    }
    return {
      now: utc(this.now), time: this.now, point, next: this.nextStep(), task: this.task,
      scenario: this.scenario, log: this.log, contact: this.contact(), visible: Boolean(window), window,
      rate: RATE, telemetry: { battery: this.battery(), minimumBattery: BATTERY_MIN,
        temperature: 18, memory: MEMORY, at: sampled ? utc(sampled) : null,
        packet: {
          at: this.lastTmTime != null ? utc(this.lastTmTime) : null,
          age: this.lastTmTime != null ? this.now - this.lastTmTime : null,
          stale: this.lastTmTime != null && (this.now - this.lastTmTime) > TM_STALE,
        } },
      attitude: { sample: this.sample, history: this.history.slice(-80), limit: ANGLE_LIMIT,
        tolerance: TOLERANCE, shootLimit: SHOOT_ANGLE },
    };
  }
}
