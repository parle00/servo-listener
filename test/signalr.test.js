const test = require("node:test");
const assert = require("node:assert/strict");

const { createSignalRClient } = require("../services/signalr.service");
const { fakeSignalRModule, silentLogger } = require("./helpers");

test("SignalR: Basic kimlik doğrulama başlığı ve ReceiveAngles olayı korunur", async () => {
  const signalR = fakeSignalRModule();
  const received = [];
  const client = createSignalRClient({
    url: "https://socket.example/hub",
    username: "user",
    password: "pass",
    onAngles: (data) => received.push(data),
    logger: silentLogger(),
    signalR,
  });

  await client.start();
  const connection = signalR.built[0];
  assert.equal(connection.url, "https://socket.example/hub");
  assert.equal(
    connection.options.headers.Authorization,
    `Basic ${Buffer.from("user:pass").toString("base64")}`,
  );
  assert.equal(client.status().connected, true);

  connection.emit("ReceiveAngles", { x: 90, y: 110 });
  assert.deepEqual(received, [{ x: 90, y: 110 }]);
  await client.stop();
});

test("SignalR: bağlantı kurulamazsa çökmez, yeniden dener", async () => {
  const signalR = fakeSignalRModule({ failStart: true });
  const logger = silentLogger();
  const client = createSignalRClient({
    url: "https://socket.example/hub",
    username: "u",
    password: "p",
    onAngles: () => {},
    logger,
    signalR,
    retryMs: 20,
  });

  await client.start();
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.ok(signalR.built[0].startCalls >= 2);
  assert.ok(logger.errors.some((e) => e.includes("SignalR hatası")));
  await client.stop();
  const calls = signalR.built[0].startCalls;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(signalR.built[0].startCalls, calls, "stop sonrası yeniden deneme olmamalı");
});

test("SignalR: bilgiler eksikse uygulama çökmez, yalnızca raporlanır", async () => {
  const logger = silentLogger();
  const client = createSignalRClient({ onAngles: () => {}, logger, signalR: fakeSignalRModule() });
  await client.start();
  assert.equal(client.status().configured, false);
  assert.ok(logger.errors.some((e) => e.includes("SignalR bağlantı bilgileri eksik")));
});
