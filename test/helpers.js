// Test yardımcıları: donanım ve dış bağımlılıkların sahteleri.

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

// child_process.spawn sahtesi. ignoreSigterm: SIGTERM'i yok sayan süreç.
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
    child.emitFrames = (n) => child.stdout.write(`frame=${n}\nfps=30.0\nprogress=continue\n`);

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

// child_process.execFile sahtesi (ffmpeg -encoders / -version / test kodlaması).
function createFakeExecFile({ missing = false, encoders = ["libx264"], hwWorks = false } = {}) {
  const calls = [];
  function execFile(file, args, options, callback) {
    calls.push({ file, args });
    setImmediate(() => {
      if (missing && file !== "pkill") {
        const error = new Error(`spawn ${file} ENOENT`);
        error.code = "ENOENT";
        callback(error, "", "");
        return;
      }
      if (args.includes("-encoders")) {
        const lines = [
          "Encoders:",
          " V..... = Video",
          " ------",
          ...encoders.map((name) => ` V....D ${name.padEnd(20)} ${name} encoder`),
          " A....D aac                  AAC (Advanced Audio Coding)",
        ];
        callback(null, lines.join("\n"), "");
      } else if (args.includes("-version")) {
        callback(null, "ffmpeg version 6.1.1-test\n", "");
      } else if (args.includes("-c:v")) {
        // donanım encoder testi
        if (hwWorks) callback(null, "", "");
        else {
          const error = new Error("encoder failed");
          error.code = 1;
          callback(error, "", "Could not find a valid device");
        }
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

// Yerel kamera sahtesi (connection testleri için).
function fakeLocalCamera(events = [], { startError = null } = {}) {
  let streaming = false;
  let target = null;
  const status = () => ({
    transport: "RTP_H264_UDP",
    state: streaming ? "running" : "idle",
    streaming,
    target,
  });
  return {
    events,
    async start(t) {
      if (startError) throw startError;
      events.push(`local:start:${t.host}:${t.port}`);
      streaming = true;
      target = t;
      return status();
    },
    async stop() {
      if (streaming) events.push("local:stop");
      streaming = false;
      target = null;
      return status();
    },
    async updateSettings() {
      return status();
    },
    status,
    isActive: () => streaming,
    getSdp: ({ clientIp, port }) => `v=0\r\nc=IN IP4 ${clientIp}\r\nm=video ${port} RTP/AVP 96\r\n`,
    detectCapabilities: async () => ({ ffmpegAvailable: true, version: "test", encoders: ["libx264"], error: null }),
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
