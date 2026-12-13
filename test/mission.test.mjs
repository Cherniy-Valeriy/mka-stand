import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { Mission } from "../site/mission.js";
import { crc16, buildTc, buildTm, hexstr, TC_LEN, TM_LEN } from "../site/protocol.js";

const orbit = JSON.parse(readFileSync(new URL("../site/orbit.json", import.meta.url), "utf8"));
const photo = new URL("../site/scene.jpg", import.meta.url);

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

function stepUntil(mission, condition) {
  for (let count = 0; count < 30 && !condition(); count++) mission.advance();
  assert.ok(condition(), "Условие должно выполниться в пределах прогона");
}

function upload(scenario) {
  const mission = new Mission(orbit);
  if (scenario) mission.action("scenario", scenario);
  mission.submit("Наблюдение береговой линии");
  mission.advance();
  assert.equal(mission.task.status, "accepted");
  return mission;
}

test("Поворот, возврат к надиру и получение полного кадра", () => {
  assert.equal(orbit.sceneBytes, statSync(photo).size);
  const mission = upload();
  mission.action("attitude", 15);
  stepUntil(mission, () => mission.command.status === "held");
  assert.ok(Math.abs(15 - mission.angle) <= 0.5);
  mission.action("attitude", 0);
  stepUntil(mission, () => mission.command.status === "held");
  stepUntil(mission, () => mission.task.status === "received");
  assert.equal(mission.task.received, orbit.sceneBytes);
  mission.action("quality", "clear");
  assert.equal(mission.task.quality, "clear");
});

test("Поворот блокируется вне сеанса и при низком заряде", () => {
  assert.throws(() => new Mission(orbit).setAttitude(15), /сеансе/);
  const mission = upload("low_power");
  assert.throws(() => mission.setAttitude(15), /заряд/);
  stepUntil(mission, () => mission.task.status === "rejected");
});

test("Борт отклоняет съёмку вне допуска наведения", () => {
  const mission = upload();
  mission.setAttitude(-15);
  stepUntil(mission, () => mission.task.status === "rejected");
  assert.match(mission.task.reason, /наведения/);
});

test("Обрыв сохраняет часть кадра, резервный сеанс завершает передачу", () => {
  const mission = upload("interrupted");
  stepUntil(mission, () => mission.log.some((entry) => entry.message.includes("Канал прерван")));
  assert.equal(mission.task.received, 28_800);
  stepUntil(mission, () => mission.task.status === "received");
  assert.equal(mission.task.received, orbit.sceneBytes);
});

test("CRC-16/CCITT-FALSE: эталонный вектор", () => {
  assert.equal(crc16(ascii("123456789")), 0x29b1);
});

test("TC-кадр: 15 байт, поля и CRC", () => {
  const frame = buildTc(1, 1797572665, 15);
  assert.equal(frame.length, TC_LEN);                 // 15
  assert.equal(frame[0], 0x1f); assert.equal(frame[1], 0x2b);   // sync
  assert.equal((frame[2] << 8) | frame[3], 0x002b);             // APID
  assert.equal((frame[4] << 8) | frame[5], 1);                  // sequence
  assert.equal((frame[11] << 8) | frame[12], 1500);             // value 15.00°
  assert.equal(crc16(frame.slice(0, 13)), (frame[13] << 8) | frame[14]); // CRC в кадре
  assert.equal(hexstr(frame), "1F 2B 00 2B 00 01 6B 24 C8 39 10 05 DC 99 D7");
  const negative = buildTc(1, 1797572665, -25);
  assert.equal((negative[11] << 8) | negative[12], 0xf63c);     // −25.00° → −2500
});

test("TM-кадр: 18 байт, поля и CRC", () => {
  const frame = buildTm(1, 1797572665, 0, 15, 1, 78);
  assert.equal(frame.length, TM_LEN);                 // 18
  assert.equal((frame[2] << 8) | frame[3], 0x002a);             // APID
  assert.equal((frame[12] << 8) | frame[13], 1500);             // target
  assert.equal(frame[14], 1);                                   // status поворот
  assert.equal(crc16(frame.slice(0, 16)), (frame[16] << 8) | frame[17]);
  assert.equal(hexstr(frame), "1F 2B 00 2A 00 01 6B 24 C8 39 00 00 05 DC 01 4E C7 12");
});

test("Команда пишет TC и TM сразу, ACK приходит на следующем шаге", () => {
  const mission = upload();
  mission.action("attitude", 15);
  let msgs = mission.log.map((e) => e.message);
  assert.ok(msgs.some((m) => m.startsWith("TC-001 → борт: SET_ATTITUDE +15.00°")));
  assert.ok(msgs.some((m) => m.startsWith("TC-001 HEX: 1F 2B")));
  assert.ok(!msgs.some((m) => m === "ACK TC-001: борт подтвердил приём"));  // ACK ещё нет
  assert.ok(msgs.some((m) => m.startsWith("TM-002 ← борт:")));              // TM команды сразу
  mission.advance();                                                         // +1 с
  msgs = mission.log.map((e) => e.message);
  assert.ok(msgs.some((m) => m === "ACK TC-001: борт подтвердил приём"));   // ACK пришёл
});

test("Команда вне сеанса и при низком заряде не создаёт TC", () => {
  const fresh = new Mission(orbit);
  assert.throws(() => fresh.setAttitude(15), /сеансе/);
  assert.ok(!fresh.log.some((e) => e.message.startsWith("TC-")));   // в журнале нет кадра
  const low = upload("low_power");
  assert.throws(() => low.setAttitude(15), /заряд/);
  assert.ok(!low.log.some((e) => e.message.startsWith("TC-")));
});

test("Уставка вне диапазона или нечисловая не создаёт TC", () => {
  const mission = upload();
  assert.throws(() => mission.setAttitude(30), /Допустимый угол/);
  assert.throws(() => mission.setAttitude(-30), /Допустимый угол/);
  assert.throws(() => mission.setAttitude("пятнадцать"), /Допустимый угол/);
  assert.ok(!mission.log.some((e) => e.message.startsWith("TC-")));
});

test("no_ack: квитанции нет, команда исполнена, тайм-аут через 3 с", () => {
  const mission = upload("no_ack");
  mission.action("attitude", 15);
  assert.equal(mission.target, 15);                          // команда применена сразу
  assert.equal(mission.command.status, "moving");
  stepUntil(mission, () => mission.log.some((e) => e.message.includes("ответ не получен за 3 с")));
  assert.ok(!mission.log.some((e) => e.message === "ACK TC-001: борт подтвердил приём"));
  stepUntil(mission, () => mission.command.status === "held");
  assert.ok(Math.abs(15 - mission.angle) <= 0.5);            // поворот всё-таки завершён
});

test("Повторная команда до тайм-аута сбрасывает pending квитанцию", () => {
  const mission = upload();
  mission.action("attitude", 15);                            // pending TC-001
  mission.action("attitude", 20);                            // сбрасывает pending TC-001
  mission.advance();                                         // +1 с
  const msgs = mission.log.map((e) => e.message);
  assert.ok(msgs.some((m) => m === "ACK TC-002: борт подтвердил приём"));
  assert.ok(!msgs.some((m) => m === "ACK TC-001: борт подтвердил приём"));
  assert.ok(!msgs.some((m) => m.includes("ответ не получен")));
});

test("TM выходит каждые 5 с, а не каждый отсчёт", () => {
  const mission = upload();
  mission.action("attitude", 15);
  const before = mission.tmSequence;                         // команда дала 1 TM
  mission.advance();                                         // +1 с: каданс пропустил
  assert.equal(mission.tmSequence, before);
  for (let i = 0; i < 4; i++) mission.advance();             // +2..+5 с
  assert.equal(mission.tmSequence, before + 1);              // следующий TM ровно на +5 с
});

test("Возраст TM растёт, после 30 с — устарело", () => {
  const mission = upload();
  mission.action("attitude", 15);
  assert.equal(mission.state().telemetry.packet.age, 0);     // сразу после команды
  stepUntil(mission, () => mission.task.status === "rejected"); // съёмка вне контакта прошла
  const p = mission.state().telemetry.packet;
  assert.ok(p.age > 30);
  assert.equal(p.stale, true);
});

test("Команда блокируется при устаревшей телеметрии", () => {
  const mission = upload();
  mission.lastTmTime = mission.now - 31;                     // белый ящик: TM «постарел» (>30 с)
  assert.throws(() => mission.setAttitude(15), /устарел/);
  assert.ok(!mission.log.some((e) => e.message.startsWith("TC-")));
});
