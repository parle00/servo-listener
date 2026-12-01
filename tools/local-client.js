#!/usr/bin/env node
// Cihaz WebRTC referans istemcisi ve test aracı (werift ile; mobil uygulamanın
// react-native-webrtc ile izleyeceği akışın çalışan örneği). LOCAL (HTTP
// signaling, aynı Wi-Fi) ve REMOTE (SignalR WebRtcHub, internet) aynı komutlarla.
//
// Kullanım:
//   node tools/local-client.js [seçenekler] <komut>
//   Anahtar: LOCAL_PAIRING_KEY=<hex> ortam değişkeni veya --key-file <dosya>
//   REMOTE: --remote --device <deviceId>; hub adresi ve Basic kimlik bilgileri
//           .env'den (WEBRTC_HUB_URL, SIGNALR_USERNAME, SIGNALR_PASSWORD), STUN/TURN
//           REMOTE_STUN_URLS / REMOTE_TURN_* (varsayılan: stun:stun.l.google.com:19302)
//
// Komutlar:
//   info      Cihaz bilgisi (LOCAL, kimlik doğrulama gerekmez)
//   health    Sağlık durumu (LOCAL)
//   online    Cihaz hub'a bağlı mı (REMOTE: IsDeviceOnline)
//   sweep     Bağlan, X/Y eksenlerini 50 Hz ile DataChannel üzerinden gez
//   camera    Bağlan, görüntüyü al; kare / fps / anahtar kare ve ICE yolu (P2P/TURN)
//   view      Tarayıcıda izle: http://127.0.0.1:8090 (düşük gecikmeli WebRTC izleyici,
//             ok tuşlarıyla servo, ICE yolu, RTT/kayıp/jitter, gecikme ölçümü için ms saati)
//
// Seçenekler:
//   --host 192.168.50.1 --api-port 8080  --seconds 10  --client-id cli-test
//   --key-file <dosya>
//   --remote  --device rascal-xxxxxxxxxxxx  --hub-url https://.../hubs/webrtc
//   --sweep             camera: görüntü alırken servoları da 50 Hz ile gez
//   --resolution 720p   camera/view: 480p | 720p | 1080p (kontrol kanalından)
//   --fps 30 --bitrate 1500 --keyframe-ms 1000
//   --view-port 8090

const crypto = require("node:crypto");
const dgram = require("node:dgram");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { RTCPeerConnection, useH264 } = require("werift");
const protocol = require("../services/protocol");
const { remoteIceServers } = require("../config");
const { DEFAULT_AP_ADDRESS } = require("../services/ap-network");

function parseArgs(argv) {
  const opts = {
    host: DEFAULT_AP_ADDRESS,
    apiPort: 8080,
    seconds: 10,
    keyFile: null,
    clientId: "cli-test",
    sweep: false,
    camera: {},
    viewPort: 8090,
    remote: false,
    device: null,
    hubUrl: null,
    command: null,
  };
  const num = (value, name) => {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`${name} sayı olmalı`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--host") opts.host = next();
    else if (arg === "--api-port") opts.apiPort = num(next(), arg);
    else if (arg === "--seconds") opts.seconds = num(next(), arg);
    else if (arg === "--key-file") opts.keyFile = next();
    else if (arg === "--client-id") opts.clientId = next();
    else if (arg === "--sweep") opts.sweep = true;
    else if (arg === "--resolution") opts.camera.resolution = next();
    else if (arg === "--fps") opts.camera.fps = num(next(), arg);
    else if (arg === "--bitrate") opts.camera.bitrateKbps = num(next(), arg);
    else if (arg === "--keyframe-ms") opts.camera.keyframeIntervalMs = num(next(), arg);
    else if (arg === "--view-port") opts.viewPort = num(next(), arg);
    else if (arg === "--remote") opts.remote = true;
    else if (arg === "--device") opts.device = next();
    else if (arg === "--hub-url") opts.hubUrl = next();
    else if (!arg.startsWith("--")) opts.command = arg;
    else throw new Error(`Bilinmeyen seçenek: ${arg}`);
  }
  return opts;
}

function loadKey(opts) {
  const raw = opts.keyFile ? fs.readFileSync(opts.keyFile, "utf8") : process.env.LOCAL_PAIRING_KEY;
  if (!raw) throw new Error("Eşleştirme anahtarı gerekli: LOCAL_PAIRING_KEY ortam değişkeni veya --key-file");
  return Buffer.from(raw.trim(), "hex");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// H.264 RTP yükünde anahtar kare (IDR) başlangıcı var mı (tek NAL, STAP-A, FU-A).
function isKeyframeStart(payload) {
  const type = payload[0] & 0x1f;
  if (type === 5 || type === 7) return true;
  if (type === 24) return (payload[3] & 0x1f) === 7 || (payload[3] & 0x1f) === 5;
  if (type === 28) return (payload[1] & 0x80) !== 0 && (payload[1] & 0x1f) === 5;
  return false;
}

// ---------------------------------------------------------------------------
// Signaling (HTTP) — mobil uygulama da aynı üç çağrıyı yapar.
// ---------------------------------------------------------------------------

class Signaling {
  constructor(opts, pairingKey) {
    this.opts = opts;
    this.base = `http://${opts.host}:${opts.apiPort}`;
    this.key = pairingKey;
  }

  async request(method, urlPath, body) {
    const res = await fetch(this.base + urlPath, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`${method} ${urlPath} -> ${res.status} ${data?.error?.code ?? ""}: ${data?.error?.message ?? ""}`);
    }
    return data;
  }

  // 1-2: challenge + start. Cihazın kanıtını (ve teklifin bütünlüğünü) doğrular.
  async start() {
    const { deviceId } = await this.request("GET", "/api/device/info");
    const challenge = await this.request("POST", "/api/session/challenge");
    const clientNonce = crypto.randomBytes(16).toString("hex");
    const clientId = this.opts.clientId;
    const proof = protocol.hmacHex(
      this.key,
      protocol.startProofMessage({ deviceId, challengeId: challenge.challengeId, serverNonce: challenge.serverNonce, clientNonce, clientId }),
    );
    const started = await this.request("POST", "/api/session/start", {
      challengeId: challenge.challengeId,
      clientNonce,
      clientId,
      proof,
    });
    this.ctx = { deviceId, sessionId: started.sessionId, serverNonce: challenge.serverNonce, clientNonce };
    const expected = protocol.hmacHex(this.key, protocol.offerProofMessage({ ...this.ctx, sdp: started.offer.sdp }));
    if (!protocol.safeEqualHex(expected, started.serverProof)) {
      throw new Error("Cihaz kanıtı geçersiz — yanlış cihaz/anahtar ya da SDP değiştirilmiş.");
    }
    return started;
  }

  // 3: answer (HMAC'li).
  answer(sdp) {
    const proof = protocol.hmacHex(this.key, protocol.answerProofMessage({ ...this.ctx, sdp }));
    return this.request("POST", "/api/session/answer", { sessionId: this.ctx.sessionId, sdp, proof });
  }
}

// ---------------------------------------------------------------------------
// Signaling (SignalR WebRtcHub) — REMOTE. Aynı arayüz: start() / answer() / close().
// Hub yalnızca mesajları iletir; doğrulama eşleştirme anahtarıyla (HMAC) yapılır.
// ---------------------------------------------------------------------------

class HubSignaling {
  constructor(opts, pairingKey, { signalR = require("@microsoft/signalr"), env = process.env } = {}) {
    this.opts = opts;
    this.key = pairingKey;
    this.signalR = signalR;
    this.url = opts.hubUrl || env.WEBRTC_HUB_URL;
    this.username = env.SIGNALR_USERNAME;
    this.password = env.SIGNALR_PASSWORD;
    this.waiters = [];
    this.onSessionEnded = null;
  }

  async connect() {
    if (this.connection) return;
    if (!this.url || !this.username || !this.password) {
      throw new Error("REMOTE için WEBRTC_HUB_URL (ya da --hub-url), SIGNALR_USERNAME ve SIGNALR_PASSWORD gerekli.");
    }
    if (!this.opts.device) throw new Error("REMOTE için --device <deviceId> gerekli.");
    const credentials = Buffer.from(`${this.username}:${this.password}`).toString("base64");
    this.connection = new this.signalR.HubConnectionBuilder()
      .withUrl(this.url, { headers: { Authorization: `Basic ${credentials}` } })
      .build();
    this.connection.on("ReceiveSignal", (message) => {
      if (message?.fromConnectionId !== this.deviceConnectionId) return; // yalnızca cihazdan
      if (message.type === "session-ended") this.onSessionEnded?.(message.payload);
      for (const waiter of [...this.waiters]) waiter(message);
    });
    this.connection.on("DeviceDisconnected", () => this.onSessionEnded?.({ code: "DEVICE_DISCONNECTED", reason: "Cihaz hub'dan ayrıldı." }));
    await this.connection.start();
  }

  online() {
    return this.connect().then(() => this.connection.invoke("IsDeviceOnline", this.opts.device));
  }

  // Cihaza istek gönder, yanıt türünü ya da bu isteğe ait hatayı bekle.
  request(type, payload, replyType, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const done = (fn, value) => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        fn(value);
      };
      const waiter = (message) => {
        if (message.type === replyType) done(resolve, message.payload);
        else if (message.type === "error" && message.payload?.requestType === type) {
          done(reject, new Error(`${type} -> ${message.payload.code}: ${message.payload.message}`));
        }
      };
      const timer = setTimeout(() => done(reject, new Error(`${type}: cihazdan yanıt gelmedi (zaman aşımı)`)), timeoutMs);
      this.waiters.push(waiter);
      this.connection
        .invoke("SendSignal", { targetConnectionId: this.deviceConnectionId, type, payload })
        .catch((error) => done(reject, error));
    });
  }

  async start() {
    await this.connect();
    this.deviceConnectionId = await this.connection.invoke("ConnectToDevice", this.opts.device);
    if (!this.deviceConnectionId) throw new Error("Cihaz çevrimdışı.");
    const challenge = await this.request("challenge", {}, "challenge");
    if (challenge.deviceConnectionId !== this.deviceConnectionId) throw new Error("Beklenmeyen cihaz bağlantısı.");
    const clientNonce = crypto.randomBytes(16).toString("hex");
    const clientId = this.opts.clientId;
    this.ctx = {
      deviceId: this.opts.device,
      deviceConnectionId: this.deviceConnectionId,
      viewerConnectionId: this.connection.connectionId,
      serverNonce: challenge.serverNonce,
      clientNonce,
    };
    const proof = protocol.hmacHex(
      this.key,
      protocol.remote.startProofMessage({ ...this.ctx, challengeId: challenge.challengeId, clientId }),
    );
    const started = await this.request("start", { challengeId: challenge.challengeId, clientNonce, clientId, proof }, "offer");
    this.ctx.sessionId = started.sessionId;
    const expected = protocol.hmacHex(this.key, protocol.remote.offerProofMessage({ ...this.ctx, sdp: started.offer.sdp }));
    if (!protocol.safeEqualHex(expected, started.serverProof)) {
      throw new Error("Cihaz kanıtı geçersiz — yanlış cihaz/anahtar ya da SDP değiştirilmiş.");
    }
    return started;
  }

  answer(sdp) {
    const proof = protocol.hmacHex(this.key, protocol.remote.answerProofMessage({ ...this.ctx, sdp }));
    return this.request("answer", { sessionId: this.ctx.sessionId, sdp, proof }, "answer-ok");
  }

  async close() {
    try {
      await this.connection?.stop();
    } catch {
      // önemli değil
    }
  }
}

const createSignaling = (opts, key, deps) => (opts.remote ? new HubSignaling(opts, key, deps) : new Signaling(opts, key));

// ---------------------------------------------------------------------------
// werift istemcisi
// ---------------------------------------------------------------------------

// Cihaza giden yerel arayüz adresi (cihaz ICE çiftlerini oturumun IP'siyle sınırlar).
function localAddressFor(host) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.connect(9, host, () => {
      const { address } = socket.address();
      socket.close();
      resolve(address);
    });
    socket.on("error", () => resolve(null));
  });
}

async function connect(opts, key, { onRtp, heartbeat: sendHeartbeat = true, signalR, env = process.env, iceOptions = {} } = {}) {
  const signaling = createSignaling(opts, key, { signalR, env });
  const t0 = performance.now();
  let ended = null;
  const endedPromise = new Promise((_, reject) => {
    signaling.onSessionEnded = (info) => {
      ended = info;
      reject(new Error(`Cihaz oturumu kapattı: ${info?.code} — ${info?.reason}`));
    };
  });
  endedPromise.catch(() => {});
  let started;
  try {
    started = await signaling.start();
  } catch (error) {
    await signaling.close?.();
    throw error;
  }

  // LOCAL: yalnızca cihaza giden yerel arayüz, STUN/TURN yok.
  // REMOTE: yapılandırılmış STUN (varsayılan Google) ve varsa TURN.
  const localIp = opts.remote ? null : await localAddressFor(opts.host);
  const pc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [] },
    iceServers: opts.remote ? remoteIceServers(env) : [],
    iceUseDefaultStunServer: false,
    iceUseIpv6: false,
    ...(localIp ? { iceInterfaceAddresses: { udp4: localIp } } : {}),
    ...iceOptions,
  });
  const channels = {};
  const opened = new Promise((resolve) => {
    pc.onDataChannel.subscribe((channel) => {
      channels[channel.label] = channel;
      channel.stateChanged.subscribe((state) => {
        if (state === "open" && channels.servo?.readyState === "open" && channels.control?.readyState === "open") resolve();
      });
    });
  });
  if (onRtp) pc.onTrack.subscribe((track) => track.onReceiveRtp.subscribe(onRtp));

  await pc.setRemoteDescription(started.offer);
  await pc.setLocalDescription(await pc.createAnswer());
  if (pc.iceGatheringState !== "complete") {
    await new Promise((resolve) => pc.iceGatheringStateChange.subscribe((s) => s === "complete" && resolve()));
  }
  try {
    await signaling.answer(pc.localDescription.sdp);
    const limitMs = opts.remote ? 35_000 : 10_000;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("WebRTC bağlantısı kurulamadı (ICE zaman aşımı).")), limitMs);
    });
    await Promise.race([opened, endedPromise, timeout]).finally(() => clearTimeout(timer));
  } catch (error) {
    await pc.close();
    await signaling.close?.();
    throw error;
  }
  const connectMs = Math.round(performance.now() - t0);

  // Kontrol kanalı: istek/yanıt (id ile).
  let nextId = 1;
  const pending = new Map();
  channels.control.onMessage.subscribe((data) => {
    const message = JSON.parse(String(data));
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const control = (t, extra = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, (m) => (m.t === "error" ? reject(new Error(`${m.code}: ${m.message}`)) : resolve(m)));
      channels.control.send(JSON.stringify({ id, t, ...extra }));
    });

  // Heartbeat: komut yokken bile 1 sn'de bir (cihaz varsayılan 3 sn sessizlikte oturumu kapatır).
  const heartbeat = sendHeartbeat
    ? setInterval(() => {
        if (channels.control.readyState === "open") channels.control.send('{"t":"hb"}');
      }, 1000)
    : null;

  let seq = 0;
  return {
    connectMs,
    sessionId: started.sessionId,
    control,
    sendMove(x, y) {
      channels.servo.send(JSON.stringify({ t: "move", seq: ++seq, x, y }));
    },
    ended: () => ended,
    async close() {
      clearInterval(heartbeat);
      try {
        channels.control.send('{"t":"bye"}');
        await sleep(100);
      } catch {
        // kapanmış olabilir
      }
      await pc.close();
      await signaling.close?.();
    },
  };
}

// X/Y eksenlerini 50 Hz (20 ms) komutlarla sinüs şeklinde gezer.
async function sweep(link, seconds) {
  const end = Date.now() + seconds * 1000;
  const t0 = Date.now();
  let sent = 0;
  while (Date.now() < end) {
    const t = (Date.now() - t0) / 1000;
    link.sendMove(Math.round(90 + 50 * Math.sin(t * 1.2)), Math.round(110 + 30 * Math.sin(t * 0.8)));
    sent++;
    await sleep(20);
  }
  link.sendMove(90, 110);
  return sent;
}

// Cihazın bildirdiği seçilmiş ICE çifti: relay yoksa doğrudan P2P.
function formatPath(path) {
  if (!path) return "ICE yolu: henüz bilinmiyor";
  return `ICE yolu: ${path.relay ? "TURN (relay)" : "doğrudan (P2P)"} — cihaz ${path.local} <-> istemci ${path.remote}`;
}

function formatCamera(camera) {
  const s = camera.stats ?? {};
  return (
    `durum=${camera.state} ${camera.settings?.width}x${camera.settings?.height} ` +
    `cihaz: kare=${s.frames} fps=${s.fps} yeniden başlatma=${s.restarts}` +
    (camera.lastError ? ` hata=${camera.lastError.code}` : "")
  );
}

// ---------------------------------------------------------------------------
// view: tarayıcı izleyici (WebRTC tarayıcıda; signaling ve HMAC bu süreçte)
// ---------------------------------------------------------------------------

function serveViewer(opts, key) {
  const html = fs.readFileSync(path.join(__dirname, "viewer.html"), "utf8");
  let signaling = null;
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } else if (req.method === "POST" && req.url === "/start") {
        await signaling?.close?.();
        signaling = createSignaling(opts, key);
        signaling.onSessionEnded = (info) => console.log(`Cihaz oturumu kapattı: ${info?.code} — ${info?.reason}`);
        const started = await signaling.start();
        // Tarayıcı aynı ICE sunucularını kullanır (REMOTE: STUN/TURN; LOCAL: yok).
        // TURN bilgisi yalnızca bu bilgisayardaki sayfaya (127.0.0.1) gider.
        reply(200, { offer: started.offer, iceServers: opts.remote ? remoteIceServers(process.env) : [], remote: opts.remote });
      } else if (req.method === "POST" && req.url === "/answer") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { sdp } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        reply(200, await signaling.answer(sdp));
      } else {
        reply(404, { error: "yok" });
      }
    } catch (error) {
      reply(500, { error: error.message });
    }
  });
  // Yalnızca bu bilgisayardan erişilebilir (127.0.0.1); tarayıcıda güvenli bağlam.
  server.listen(opts.viewPort, "127.0.0.1", () => {
    console.log(
      `Tarayıcıda açın: http://127.0.0.1:${opts.viewPort}  (${opts.remote ? `REMOTE, cihaz ${opts.device}` : `LOCAL, ${opts.host}`}; Ctrl+C ile çıkış)`,
    );
  });
}

// ---------------------------------------------------------------------------

async function main() {
  // REMOTE için hub adresi, Basic kimlik bilgileri ve STUN/TURN ayarları .env'den.
  require("dotenv").config({ quiet: true, path: path.join(__dirname, "..", ".env") });
  const opts = parseArgs(process.argv.slice(2));
  const signaling = new Signaling(opts, null);

  if (opts.command === "online") {
    const hub = new HubSignaling({ ...opts, remote: true }, null);
    try {
      const online = await hub.online();
      console.log(`${opts.device}: ${online ? "çevrimiçi (hub'a kayıtlı)" : "çevrimdışı"}`);
      if (!online) process.exitCode = 1;
    } finally {
      await hub.close();
    }
    return;
  }
  if (opts.command === "info" || opts.command === "health") {
    console.log(JSON.stringify(await signaling.request("GET", `/api/device/${opts.command}`), null, 2));
    return;
  }
  if (opts.command === "view") {
    serveViewer(opts, loadKey(opts));
    return;
  }
  if (!["sweep", "camera"].includes(opts.command)) {
    console.log("Komut: info | health | online | sweep | camera | view  (ayrıntı: dosya başındaki açıklama)");
    process.exitCode = 2;
    return;
  }

  const key = loadKey(opts);
  const video = { packets: 0, frames: 0, keyframes: 0, firstKeyframeMs: null, times: [], frameKey: false };
  const t0 = performance.now();
  const link = await connect(opts, key, {
    onRtp: (rtp) => {
      video.packets++;
      if (rtp.payload.length && isKeyframeStart(rtp.payload)) video.frameKey = true;
      if (!rtp.header.marker) return;
      // Kare sonu (marker): kare bazında say (x264 bir IDR'yi birden çok dilimle gönderir).
      video.frames++;
      if (video.frameKey) {
        video.keyframes++;
        if (video.firstKeyframeMs === null) video.firstKeyframeMs = Math.round(performance.now() - t0);
      }
      video.frameKey = false;
      video.times.push(performance.now());
      if (video.times.length > 120) video.times = video.times.slice(-60);
    },
  });
  console.log(
    `Bağlandı (${opts.remote ? "REMOTE" : "LOCAL"}, oturum ${link.sessionId.slice(0, 8)}…, signaling + ICE + DTLS: ${link.connectMs} ms)`,
  );
  await sleep(300);
  console.log(formatPath((await link.control("status")).session.path));

  let closing = false;
  const finish = async () => {
    if (closing) return;
    closing = true;
    await link.close();
  };
  process.on("SIGINT", () => finish().finally(() => process.exit(130)));

  try {
    if (Object.keys(opts.camera).length) {
      const result = await link.control("camera", { settings: opts.camera });
      console.log(`Kamera ayarları: ${formatCamera(result.camera)}`);
    }

    if (opts.command === "sweep") {
      console.log(`${opts.seconds} sn boyunca 50 Hz servo komutu gönderiliyor...`);
      console.log(`${await sweep(link, opts.seconds)} komut gönderildi.`);
      const status = await link.control("status");
      console.log(`Cihaz: ${status.session.moves} komut uyguladı.`);
    }

    if (opts.command === "camera") {
      const stats = setInterval(async () => {
        const t = performance.now();
        const recent = video.times.filter((ft) => t - ft <= 2000);
        const fps = recent.length >= 2 ? (recent.length - 1) / ((recent.at(-1) - recent[0]) / 1000) : 0;
        const status = await link.control("status").catch(() => null);
        console.log(
          `[istemci] alınan kare=${video.frames} fps=${fps.toFixed(1)} IDR=${video.keyframes} ` +
            `ilk IDR=${video.firstKeyframeMs ?? "-"} ms | [${status ? formatCamera(status.camera) : "-"}]` +
            (status?.session.path?.relay ? " | TURN" : ""),
        );
      }, 2000);
      if (opts.sweep) {
        console.log("Görüntü alınırken 50 Hz servo komutu gönderiliyor...");
        console.log(`${await sweep(link, opts.seconds)} komut gönderildi.`);
      } else {
        await sleep(opts.seconds * 1000);
      }
      clearInterval(stats);
      if (video.frames === 0) {
        console.error("Görüntü alınamadı.");
        process.exitCode = 1;
      }
    }
  } finally {
    await finish();
  }
}

if (require.main === module) {
  main()
    .then(() => {
      if (parseArgs(process.argv.slice(2)).command !== "view") setTimeout(() => process.exit(process.exitCode ?? 0), 200);
    })
    .catch((error) => {
      console.error("Hata:", error.message);
      process.exit(1);
    });
}

module.exports = { Signaling, HubSignaling, connect, isKeyframeStart, formatPath };
