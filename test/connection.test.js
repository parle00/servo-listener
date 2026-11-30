const test = require("node:test");
const assert = require("node:assert/strict");

const { createConnectionManager } = require("../services/connection.service");
const { createServoController } = require("../services/servo.service");
const { fakePwm, fakeLocalCamera, fakeRemoteCamera, silentLogger, SERVO_CONFIG } = require("./helpers");

async function setup({ initialMode = "REMOTE", release } = {}) {
  const events = [];
  const servo = createServoController({ pwm: fakePwm(), config: SERVO_CONFIG, logger: silentLogger() });
  await servo.init();
  const localCamera = fakeLocalCamera(events);
  const remoteCamera = fakeRemoteCamera(events);
  const connection = createConnectionManager({
    initialMode,
    defaultMode: "REMOTE",
    servo,
    localCamera,
    remoteCamera,
    cameraDevice: "/dev/video0",
    logger: silentLogger(),
    waitRelease: async () => {
      events.push("release-check");
      return release ?? { released: true, verified: true, holders: [] };
    },
  });
  connection.init();
  return { connection, servo, events, localCamera, remoteCamera };
}

test("varsayılan REMOTE: SignalR aktif, VDO.Ninja başlatılır", async () => {
  const { connection, servo, events } = await setup();
  assert.equal(connection.getMode(), "REMOTE");
  assert.equal(servo.getActiveSource(), "signalr");
  assert.deepEqual(events, ["remote:start"]);
});

test("CONNECTION_MODE=LOCAL ile açılışta VDO.Ninja başlatılmaz", async () => {
  const { connection, servo, events } = await setup({ initialMode: "LOCAL" });
  assert.equal(connection.getMode(), "LOCAL");
  assert.equal(servo.getActiveSource(), "webrtc");
  assert.deepEqual(events, []);
});

test("REMOTE -> LOCAL: servo kaynağı yerel WebRTC, VDO.Ninja durur, kamera serbest kontrolü", async () => {
  const { connection, servo, events } = await setup();
  const result = await connection.setMode("LOCAL");
  assert.equal(result.changed, true);
  assert.equal(servo.getActiveSource(), "webrtc");
  assert.deepEqual(events, ["remote:start", "remote:stop", "release-check"]);
  assert.equal(result.camera.lastRelease.released, true);

  // LOCAL modda SignalR hareketi uygulanmaz.
  assert.equal(servo.applyAngles({ x: 10, y: 100 }, "signalr").reason, "INACTIVE_SOURCE");
  assert.equal(servo.applyAngles({ x: 10, y: 100 }, "webrtc").ok, true);
});

test("LOCAL -> REMOTE: önce yerel yayın durur, serbest kontrolü, sonra VDO.Ninja", async () => {
  const { connection, servo, events, localCamera } = await setup();
  await connection.setMode("LOCAL");
  await localCamera.start(); // yerel oturum kamerayı başlatır
  events.length = 0;

  await connection.setMode("REMOTE");
  assert.deepEqual(events, ["local:stop", "release-check", "remote:start"]);
  assert.equal(servo.getActiveSource(), "signalr");
  assert.equal(servo.applyAngles({ x: 10, y: 100 }, "webrtc").reason, "INACTIVE_SOURCE");
});

test("aynı moda geçiş bir şey değiştirmez", async () => {
  const { connection, events } = await setup();
  const result = await connection.setMode("REMOTE");
  assert.equal(result.changed, false);
  assert.deepEqual(events, ["remote:start"]);
});

test("geçersiz mod reddedilir", async () => {
  const { connection } = await setup();
  await assert.rejects(connection.setMode("HYBRID"), { code: "BAD_REQUEST" });
});

test("eşzamanlı mod değişiklikleri sıralı işlenir, iki yayın aynı anda açık kalmaz", async () => {
  const { connection, events, localCamera, remoteCamera } = await setup();
  await Promise.all([
    connection.setMode("LOCAL").then(() => localCamera.start()),
    connection.setMode("REMOTE"),
    connection.setMode("LOCAL"),
  ]);
  assert.equal(connection.getMode(), "LOCAL");
  assert.equal(remoteCamera.isActive(), false);
  assert.equal(localCamera.isActive(), false); // REMOTE geçişinde durdu
  // Her başlatmadan önce diğer yöntem durdurulmuş olmalı.
  let remoteOn = true;
  let localOn = false;
  for (const e of events) {
    if (e === "remote:start") {
      assert.equal(localOn, false);
      remoteOn = true;
    }
    if (e === "remote:stop") remoteOn = false;
    if (e.startsWith("local:start")) {
      assert.equal(remoteOn, false);
      localOn = true;
    }
    if (e === "local:stop") localOn = false;
  }
});

test("kamera serbest kalmazsa raporlanır, başka süreçler sonlandırılmaz", async () => {
  const holders = [{ pid: 999, name: "other-app" }];
  const { connection } = await setup({ release: { released: false, verified: true, holders } });
  const result = await connection.setMode("LOCAL");
  assert.equal(result.camera.lastRelease.released, false);
  assert.deepEqual(result.camera.lastRelease.holders, holders);
});

test("kapanışta her iki kamera da durdurulur, sonra yeni yayın açılmaz", async () => {
  const { connection, events, remoteCamera } = await setup();
  await connection.shutdown();
  assert.ok(events.includes("remote:stop"));
  assert.ok(events.includes("local:shutdown"));
  await assert.rejects(connection.setMode("LOCAL"), { code: "SHUTTING_DOWN" });
  assert.equal(remoteCamera.isActive(), false);
});
