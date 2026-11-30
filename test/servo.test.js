const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createServoController, createSysfsPwm, parseAngle } = require("../services/servo.service");
const { fakePwm, silentLogger, SERVO_CONFIG } = require("./helpers");

const dutyFor = (angle) => Math.round((500 + (angle / 180) * 2000) * 1000);

async function makeServo(overrides = {}) {
  const pwm = fakePwm();
  const logger = silentLogger();
  const servo = createServoController({ pwm, config: { ...SERVO_CONFIG, ...overrides }, logger });
  await servo.init();
  return { servo, pwm, logger };
}

test("açı eşlemesi korunur: X ters çevrilir, Y alt sınırı uygulanır", async () => {
  const { servo, pwm } = await makeServo();

  servo.applyAngles({ x: 30, y: 110 }, "signalr");
  assert.equal(pwm.lastDuty(0), dutyFor(150)); // 180 - 30
  assert.equal(pwm.lastDuty(1), dutyFor(110));

  servo.applyAngles({ x: 90, y: 10 }, "signalr");
  assert.equal(pwm.lastDuty(0), dutyFor(90));
  assert.equal(pwm.lastDuty(1), dutyFor(40)); // SERVO_MIN_Y
});

test("SignalR biçimleri (X/Y büyük harf, string sayı) önceki gibi kabul edilir", async () => {
  const { servo } = await makeServo();
  assert.deepEqual(servo.applyAngles({ X: "45", Y: "120" }, "signalr"), { ok: true, changed: true });
  assert.deepEqual(servo.getStatus().target, { x: 135, y: 120 });
});

test("sınır dışı açılar 0-180'e kırpılır (merkezi fonksiyon)", async () => {
  const { servo } = await makeServo();
  servo.applyAngles({ x: -50, y: 500 }, "signalr");
  assert.deepEqual(servo.getStatus().target, { x: 180, y: 180 });
  assert.equal(parseAngle(Number.NaN), null);
  assert.equal(parseAngle("abc"), null);
  assert.equal(parseAngle(null), null);
});

test("geçersiz açı reddedilir, servo hareket etmez", async () => {
  const { servo, pwm } = await makeServo();
  const result = servo.applyAngles({ x: "abc", y: 100 }, "signalr");
  assert.deepEqual(result, { ok: false, reason: "INVALID_ANGLE" });
  assert.equal(pwm.writes.length, 0);
});

test("aktif olmayan kaynak servoyu süremez (iki kaynak aynı anda kontrol edemez)", async () => {
  const { servo, pwm } = await makeServo();

  servo.applyAngles({ x: 90, y: 90 }, "signalr");
  const writesBefore = pwm.writes.length;

  assert.equal(servo.applyAngles({ x: 10, y: 10 }, "webrtc").reason, "INACTIVE_SOURCE");
  assert.equal(pwm.writes.length, writesBefore);

  servo.setActiveSource("webrtc");
  assert.equal(servo.applyAngles({ x: 10, y: 100 }, "signalr").reason, "INACTIVE_SOURCE");
  assert.equal(servo.applyAngles({ x: 10, y: 100 }, "webrtc").ok, true);
  assert.deepEqual(servo.getStatus().target, { x: 170, y: 100 });
  assert.deepEqual(servo.getStatus().stats.inactiveSource, { webrtc: 1, signalr: 1 });
});

test("kaynak değişince servo son pozisyonunu korur", async () => {
  const { servo, pwm } = await makeServo();
  servo.applyAngles({ x: 60, y: 100 }, "signalr");
  const writes = pwm.writes.length;
  servo.setActiveSource("webrtc");
  assert.equal(pwm.writes.length, writes);
  assert.deepEqual(servo.getStatus().target, { x: 120, y: 100 });
});

test("aynı açı tekrar yazılmaz", async () => {
  const { servo, pwm } = await makeServo();
  servo.applyAngles({ x: 90, y: 100 }, "signalr");
  const writes = pwm.writes.length;
  assert.deepEqual(servo.applyAngles({ x: 90, y: 100 }, "signalr"), { ok: true, changed: false });
  assert.equal(pwm.writes.length, writes);
});

test("Yerel (DataChannel) hareketleri tek tek loglanmaz, SignalR hareketleri önceki gibi loglanır", async () => {
  const { servo, logger } = await makeServo();
  servo.applyAngles({ x: 90, y: 100 }, "signalr");
  assert.equal(logger.logs.filter((l) => l.startsWith("Servo X:")).length, 1);

  servo.setActiveSource("webrtc");
  servo.applyAngles({ x: 80, y: 100 }, "webrtc", { log: false });
  assert.equal(logger.logs.filter((l) => l.startsWith("Servo X:")).length, 1);
});

test("yumuşatma açıkken hedefe kayarak varılır (latest-value-wins)", async () => {
  const { servo, pwm } = await makeServo({ smoothMs: 10 });
  servo.applyAngles({ x: 90, y: 90 }, "signalr"); // ilk açı doğrudan
  servo.applyAngles({ x: 0, y: 90 }, "signalr");
  servo.applyAngles({ x: 180, y: 90 }, "signalr"); // son komut kazanır
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(servo.getStatus().current.x, 0);
  assert.equal(pwm.lastDuty(0), dutyFor(0));
  servo.shutdown();
});

test("kapanışta PWM kanalları devre dışı bırakılır", async () => {
  const { servo, pwm } = await makeServo();
  servo.shutdown();
  assert.deepEqual(pwm.disabled, [0, 1]);
});

test("sysfs PWM sürücüsü: periyot 20 ms, duty 0, enable 1 (sahte sysfs)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwm-"));
  const chip = path.join(root, "pwmchip0");
  for (const ch of [0, 1]) fs.mkdirSync(path.join(chip, `pwm${ch}`), { recursive: true });

  const pwm = createSysfsPwm({ chip: 0, sysfs: root });
  assert.equal(pwm.findChip(), chip);
  const handle = await pwm.setupChannel(chip, 0);
  assert.equal(fs.readFileSync(path.join(chip, "pwm0", "period"), "utf8"), "20000000");
  assert.equal(fs.readFileSync(path.join(chip, "pwm0", "duty_cycle"), "utf8"), "0");
  assert.equal(fs.readFileSync(path.join(chip, "pwm0", "enable"), "utf8"), "1");

  pwm.writeDuty(handle, 1500000);
  assert.equal(fs.readFileSync(handle.duty, "utf8"), "1500000");
  pwm.disable(handle);
  assert.equal(fs.readFileSync(handle.enable, "utf8"), "0");
  fs.rmSync(root, { recursive: true, force: true });
});

test("sysfs PWM sürücüsü: donanım PWM yoksa açıklayıcı hata", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwm-"));
  const pwm = createSysfsPwm({ sysfs: root });
  assert.throws(() => pwm.findChip(), /Donanım PWM bulunamadı/);
  fs.rmSync(root, { recursive: true, force: true });
});
