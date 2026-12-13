import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { Mission } from "../site/mission.mjs";

const orbit = JSON.parse(readFileSync(new URL("../site/orbit.json", import.meta.url), "utf8"));
const photo = new URL("../site/scene.jpg", import.meta.url);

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
