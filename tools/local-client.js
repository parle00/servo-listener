#!/usr/bin/env node
// LOCAL mod referans istemcisi / test aracı.
//
// Mobil uygulamanın izlemesi gereken akışın çalışan bir örneğidir ve cihaz
// kurulumundan sonra terminalden test için kullanılır (docs/RASPBERRY-PI-DEPLOYMENT.md).
// Ek bağımlılık yok (Node 18+ fetch + dgram).
//
// Kullanım:
//   LOCAL_PAIRING_KEY=<hex> node tools/local-client.js [seçenekler] <komut>
//   node tools/local-client.js --key-file ./pairing.key sweep
//
// Komutlar:
//   info      Cihaz bilgisi (kimlik doğrulama gerekmez)
//   health    Sağlık durumu
//   sweep     Oturum aç, LOCAL moda geç, X/Y eksenlerini 50 Hz UDP ile gez
//   camera    Oturum aç, LOCAL moda geç, RTP yayını başlat, SDP'yi dosyaya yaz
//   remote    Oturum aç, REMOTE moda dön, oturumu kapat
//
// Seçenekler:
//   --host 192.168.1.1   --api-port 8080   --udp-port 5001
//   --seconds 10         --rtp-port 5000   --sdp-out ./rascal.sdp
//   --key-file <dosya>   --client-id cli-test
//   --resolution 1080p   camera: yayından önce çözünürlük (480p | 720p | 1080p)
//   --sweep              camera: yayın sürerken servoları da 50 Hz ile gez
//   --keep-mode          Oturumu kapatmadan çık (cihaz heartbeat kesilince kendisi kapatır)

const crypto = require("node:crypto");
const dgram = require("node:dgram");
const fs = require("node:fs");
const protocol = require("../services/protocol");

function parseArgs(argv) {
  const opts = {
    host: "192.168.1.1",
    apiPort: 8080,
    udpPort: null,
    seconds: 10,
    rtpPort: 5000,
    sdpOut: "./rascal.sdp",
    keyFile: null,
    clientId: "cli-test",
    keepMode: false,
    resolution: null,
    sweep: false,
    command: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--host") opts.host = next();
    else if (arg === "--api-port") opts.apiPort = Number(next());
    else if (arg === "--udp-port") opts.udpPort = Number(next());
    else if (arg === "--seconds") opts.seconds = Number(next());
    else if (arg === "--rtp-port") opts.rtpPort = Number(next());
    else if (arg === "--sdp-out") opts.sdpOut = next();
    else if (arg === "--key-file") opts.keyFile = next();
    else if (arg === "--client-id") opts.clientId = next();
    else if (arg === "--keep-mode") opts.keepMode = true;
    else if (arg === "--resolution") opts.resolution = next();
    else if (arg === "--sweep") opts.sweep = true;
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

class LocalClient {
  constructor(opts) {
    this.opts = opts;
    this.base = `http://${opts.host}:${opts.apiPort}`;
    this.httpSeq = 0;
    this.udpSeq = 0;
    this.session = null;
  }

  async request(method, path, body, { signed = false } = {}) {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const headers = {};
    if (raw) headers["Content-Type"] = "application/json";
    if (signed) {
      const seq = ++this.httpSeq;
      headers["X-Rascal-Session"] = this.session.sessionId;
      headers["X-Rascal-Seq"] = String(seq);
      headers["X-Rascal-Signature"] = protocol.hmacHex(
        this.session.key,
        protocol.httpSignatureMessage({
          sessionId: this.session.sessionId,
          seq,
          method,
          path,
          bodySha256: protocol.sha256Hex(Buffer.from(raw, "utf8")),
        }),
      );
    }
    const res = await fetch(this.base + path, { method, headers, body: raw || undefined });
    const text = await res.text();
    let data = text;
    if ((res.headers.get("content-type") || "").includes("json")) data = JSON.parse(text);
    if (!res.ok) {
      const err = new Error(`${method} ${path} -> ${res.status} ${data?.error?.code ?? ""}: ${data?.error?.message ?? text}`);
      err.response = data;
      throw err;
    }
    return data;
  }

  async startSession(pairingKey) {
    const deviceInfo = await this.request("GET", "/api/device/info");
    const challenge = await this.request("POST", "/api/session/challenge");
    const clientNonce = crypto.randomBytes(16).toString("hex");
    const proof = protocol.hmacHex(
      pairingKey,
      protocol.startProofMessage({
        deviceId: deviceInfo.deviceId,
        challengeId: challenge.challengeId,
        serverNonce: challenge.serverNonce,
        clientNonce,
        clientId: this.opts.clientId,
      }),
    );
    const started = await this.request("POST", "/api/session/start", {
      challengeId: challenge.challengeId,
      clientNonce,
      clientId: this.opts.clientId,
      proof,
    });

    // Cihazın gerçekten aynı anahtarı bildiğini doğrula (karşılıklı kimlik doğrulama).
    const expected = protocol.hmacHex(
      pairingKey,
      protocol.serverProofMessage({
        deviceId: deviceInfo.deviceId,
        sessionId: started.sessionId,
        serverNonce: challenge.serverNonce,
        clientNonce,
      }),
    );
    if (!protocol.safeEqualHex(expected, started.serverProof)) {
      throw new Error("Cihaz kanıtı (serverProof) geçersiz — yanlış cihaz veya anahtar.");
    }

    this.session = {
      ...started,
      key: protocol.deriveSessionKey(pairingKey, {
        serverNonce: challenge.serverNonce,
        clientNonce,
        sessionId: started.sessionId,
      }),
    };
    this.udpPort = this.opts.udpPort ?? started.udp.port;
    this.udp = dgram.createSocket("udp4");
    this.heartbeatTimer = setInterval(() => {
      this.request("POST", "/api/session/heartbeat", undefined, { signed: true }).catch((e) =>
        console.error("heartbeat:", e.message),
      );
    }, Math.max(250, Math.floor(started.heartbeatTimeoutMs / 3)));
    console.log(`Oturum açıldı: ${started.sessionId.slice(0, 8)}… (IP ${started.clientIp}, mod ${started.mode})`);
  }

  sendMove(x, y) {
    const packet = { v: 1, t: "move", sid: this.session.sessionId, seq: ++this.udpSeq, x, y };
    packet.mac = protocol.hmacHex(this.session.key, protocol.udpMacMessage(packet));
    this.udp.send(JSON.stringify(packet), this.udpPort, this.opts.host);
  }

  async setMode(mode) {
    const result = await this.request("PUT", "/api/connection/mode", { mode }, { signed: true });
    console.log(`Mod: ${result.mode}${result.changed ? " (değişti)" : ""}`);
    return result;
  }

  async close({ stopSession = true } = {}) {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.session && stopSession) {
      await this.request("POST", "/api/session/stop", undefined, { signed: true }).catch(() => {});
    }
    this.session = null;
    const udp = this.udp;
    this.udp = null;
    try {
      udp?.close();
    } catch {
      // zaten kapalı
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// X/Y eksenlerini 50 Hz (20 ms) komutlarla sinüs şeklinde gezer.
async function sweep(client, seconds) {
  const end = Date.now() + seconds * 1000;
  const t0 = Date.now();
  let sent = 0;
  while (Date.now() < end) {
    const t = (Date.now() - t0) / 1000;
    client.sendMove(Math.round(90 + 50 * Math.sin(t * 1.2)), Math.round(110 + 30 * Math.sin(t * 0.8)));
    sent++;
    await sleep(20);
  }
  client.sendMove(90, 110);
  return sent;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const client = new LocalClient(opts);

  if (opts.command === "info") {
    console.log(JSON.stringify(await client.request("GET", "/api/device/info"), null, 2));
    return;
  }
  if (opts.command === "health") {
    console.log(JSON.stringify(await client.request("GET", "/api/device/health"), null, 2));
    return;
  }
  if (!["sweep", "camera", "remote"].includes(opts.command)) {
    console.log("Komut: info | health | sweep | camera | remote  (ayrıntı: dosya başındaki açıklama)");
    process.exitCode = 2;
    return;
  }

  const key = loadKey(opts);
  await client.startSession(key);
  process.on("SIGINT", () => {
    client.close({ stopSession: !opts.keepMode }).finally(() => process.exit(130));
  });

  try {
    if (opts.command === "remote") {
      await client.setMode("REMOTE");
      return;
    }

    await client.setMode("LOCAL");

    if (opts.command === "sweep") {
      console.log(`${opts.seconds} sn boyunca 50 Hz servo komutu gönderiliyor...`);
      const sent = await sweep(client, opts.seconds);
      console.log(`${sent} paket gönderildi.`);
      const status = await client.request("GET", "/api/servo/status");
      console.log("Servo durumu:", JSON.stringify(status));
    }

    if (opts.command === "camera") {
      if (opts.resolution) {
        await client.request("PUT", "/api/camera/settings", { resolution: opts.resolution }, { signed: true });
      }
      const result = await client.request("POST", "/api/camera/start", { port: opts.rtpPort }, { signed: true });
      fs.writeFileSync(opts.sdpOut, result.sdp);
      console.log(`Yayın: ${JSON.stringify(result.camera)}`);
      console.log(`SDP yazıldı: ${opts.sdpOut}`);
      console.log(`İzlemek için (bu makinede): ffplay -protocol_whitelist file,udp,rtp -fflags nobuffer -flags low_delay -i ${opts.sdpOut}`);
      console.log(`${opts.seconds} sn sonra durdurulacak (Ctrl+C ile erken çıkış).`);
      if (opts.sweep) {
        console.log("Yayın sırasında 50 Hz servo komutu gönderiliyor...");
        console.log(`${await sweep(client, opts.seconds)} paket gönderildi.`);
      } else {
        await sleep(opts.seconds * 1000);
      }
      await client.request("POST", "/api/camera/stop", undefined, { signed: true });
    }
  } finally {
    await client.close({ stopSession: !opts.keepMode });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Hata:", error.message);
    process.exit(1);
  });
}

module.exports = { LocalClient };
