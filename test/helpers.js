// Test yardımcıları: donanım ve dış bağımlılıkların sahteleri.

const dgram = require("node:dgram");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

function silentLogger() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    log: (...args) => logs.push(args.join(" ")),
    error: (...args) => errors.push(args.join(" ")),
  };
}

// Donanım PWM sahtesi: sysfs yerine yazılan duty değerlerini kaydeder.
function fakePwm() {
  const writes = [];
  const disabled = [];
  return {
    writes,
    disabled,
    findChip: () => "/fake/pwmchip0",
    setupChannel: async (chip, channel) => ({ channel, duty: `${chip}/pwm${channel}/duty_cycle`, lastDuty: null }),
    writeDuty: (handle, duty) => writes.push({ channel: handle.channel, duty }),
    disable: (handle) => disabled.push(handle.channel),
    lastDuty(channel) {
      for (let i = writes.length - 1; i >= 0; i--) {
        if (writes[i].channel === channel) return writes[i].duty;
      }
      return null;
    },
  };
}

const SERVO_CONFIG = {
  channelX: 0,
  channelY: 1,
  minUs: 500,
  maxUs: 2500,
  minY: 40,
  smoothMs: 0, // testlerde yumuşatma kapalı: açı anında yazılır
  kickXDeg: 0.5,
};

// Geçerli bir H.264 RTP paketi (marker = kare sonu).
function rtpPacket(seq, { marker = true } = {}) {
  const packet = Buffer.alloc(16);
  packet[0] = 0x80;
  packet[1] = (marker ? 0x80 : 0) | 96;
  packet.writeUInt16BE(seq & 0xffff, 2);
  packet.writeUInt32BE(seq * 3000, 4);
  packet.writeUInt32BE(0x1234, 8);
  packet.set([0x65, 0x88, 0x84, 0x00], 12);
  return packet;
}

// child_process.spawn sahtesi (FFmpeg). Komut satırındaki rtp://127.0.0.1:PORT
// adresine gerçek UDP ile RTP paketi gönderir: kamera servisinin "ilk paket
// geldi" doğrulaması gerçek yoldan geçer. ignoreSigterm: SIGTERM'i yok sayan süreç.
function createFakeSpawn({ ignoreSigterm = false, autoFrames = true, failWith = null, exitImmediately = null } = {}) {
  const children = [];
  let nextPid = 1000;

  function spawn(file, args) {
    const child = new EventEmitter();
    child.file = file;
    child.args = args;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.signals = [];
    child.pid = failWith ? undefined : nextPid++;

    const exit = (code, signal) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.exitCode = code;
      child.signalCode = signal;
      setImmediate(() => child.emit("close", code, signal));
    };
    child.exit = exit;
    child.kill = (signal = "SIGTERM") => {
      child.signals.push(signal);
      if (signal === "SIGTERM" && ignoreSigterm) return true;
      exit(null, signal);
      return true;
    };
    let seq = 0;
    child.emitFrames = (n = 1) => {
      const match = /^rtp:\/\/127\.0\.0\.1:(\d+)/.exec(String(args.at(-1)));
      if (!match) return;
      const socket = dgram.createSocket("udp4");
      let sent = 0;
      for (let i = 0; i < n; i++) {
        socket.send(rtpPacket(seq++), Number(match[1]), "127.0.0.1", () => {
          if (++sent === n) socket.close();
        });
      }
    };

    children.push(child);

    setImmediate(() => {
      if (failWith) {
        const error = new Error(`spawn ${file} ${failWith}`);
        error.code = failWith;
        child.emit("error", error);
        return;
      }
      if (exitImmediately) {
        child.stderr.write(`${exitImmediately.stderr ?? "hata"}\n`);
        exit(exitImmediately.code ?? 1, null);
        return;
      }
      if (autoFrames) child.emitFrames(1);
    });

    return child;
  }

  spawn.children = children;
  spawn.alive = () => children.filter((c) => c.exitCode === null && c.signalCode === null);
  return spawn;
}

// child_process.execFile sahtesi (ffmpeg -encoders, pkill).
function createFakeExecFile({ missing = false, encoders = ["libx264"] } = {}) {
  const calls = [];
  function execFile(file, args, options, callback) {
    calls.push({ file, args });
    setImmediate(() => {
      if (missing && file !== "pkill") {
        const error = new Error(`spawn ${file} ENOENT`);
        error.code = "ENOENT";
        callback(error, "", "");
      } else if (args.includes("-encoders")) {
        callback(null, ["Encoders:", ...encoders.map((name) => ` V....D ${name.padEnd(20)} ${name} encoder`)].join("\n"), "");
      } else {
        callback(null, "", "");
      }
    });
  }
  execFile.calls = calls;
  return execFile;
}

// @microsoft/signalr sahtesi.
function fakeSignalRModule({ failStart = false } = {}) {
  const HubConnectionState = {
    Disconnected: "Disconnected",
    Connecting: "Connecting",
    Connected: "Connected",
  };
  const built = [];

  class HubConnectionBuilder {
    withUrl(url, options) {
      this.url = url;
      this.options = options;
      return this;
    }
    withAutomaticReconnect() {
      return this;
    }
    build() {
      const handlers = {};
      const connection = {
        url: this.url,
        options: this.options,
        state: HubConnectionState.Disconnected,
        handlers,
        startCalls: 0,
        on: (name, fn) => {
          handlers[name] = fn;
        },
        onreconnecting: () => {},
        onreconnected: () => {},
        onclose: (fn) => {
          handlers.__close = fn;
        },
        start: async () => {
          connection.startCalls++;
          if (failStart) {
            throw new Error("getaddrinfo ENOTFOUND socket.rascal.com.tr");
          }
          connection.state = HubConnectionState.Connected;
        },
        stop: async () => {
          connection.state = HubConnectionState.Disconnected;
        },
        emit: (name, data) => handlers[name]?.(data),
      };
      built.push(connection);
      return connection;
    }
  }

  return { HubConnectionBuilder, HubConnectionState, built };
}

// Uzak kamera (VDO.Ninja alt süreci) sahtesi.
function fakeRemoteCamera(events = []) {
  let active = false;
  return {
    events,
    start() {
      active = true;
      events.push("remote:start");
    },
    async stop() {
      if (active) events.push("remote:stop");
      active = false;
    },
    status: () => ({ transport: "WEBRTC_VDO_NINJA", enabled: active, workerRunning: active }),
    isActive: () => active,
  };
}

// Yerel kamera sahtesi: gerçek werift izi, FFmpeg yok. writeFrames(n) ile iz'e RTP yazılır.
function fakeLocalCamera(events = [], { startError = null } = {}) {
  const { MediaStreamTrack } = require("werift");
  const track = new MediaStreamTrack({ kind: "video" });
  let streaming = false;
  let settings = { width: 640, height: 480, fps: 30, bitrateKbps: 1500, keyframeIntervalMs: 1000 };
  let seq = 0;
  const status = () => ({ state: streaming ? "running" : "idle", streaming, encoder: "libx264", settings: { ...settings } });
  return {
    events,
    track,
    async start() {
      if (startError) throw startError;
      events.push("local:start");
      streaming = true;
      return status();
    },
    async stop() {
      if (streaming) events.push("local:stop");
      streaming = false;
      return status();
    },
    async updateSettings(input) {
      events.push(`local:settings:${JSON.stringify(input)}`);
      settings = { ...settings, ...input };
      return status();
    },
    writeFrames(n = 1) {
      for (let i = 0; i < n; i++) track.writeRtp(rtpPacket(seq++));
    },
    status,
    isActive: () => streaming,
    detectFfmpeg: async () => ({ available: true, libx264: true, error: null }),
    cleanupStale: async () => {},
    shutdown: async () => {
      streaming = false;
      events.push("local:shutdown");
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  throw new Error("waitFor: zaman aşımı");
}

module.exports = {
  rtpPacket,
  silentLogger,
  fakePwm,
  SERVO_CONFIG,
  createFakeSpawn,
  createFakeExecFile,
  fakeSignalRModule,
  fakeRemoteCamera,
  fakeLocalCamera,
  sleep,
  waitFor,
};
