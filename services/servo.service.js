// Servo kontrolü: donanım PWM sürücüsü + merkezi hareket fonksiyonu.
//
// SignalR (REMOTE) ve cihazın WebRTC DataChannel'ı (LOCAL / REMOTE_WEBRTC) aynı applyAngles() fonksiyonunu kullanır.
// Aynı anda yalnızca bir kaynak (activeSource) servoları sürebilir; diğer
// kaynaktan gelen komutlar uygulanmaz.
//
// PWM, açı eşlemesi, eksen yönleri, sınırlar ve yumuşatma mantığı önceki
// server.js'ten değiştirilmeden taşınmıştır.

const fs = require("node:fs");
const path = require("node:path");

// GPIO12 ve GPIO13 donanım PWM pinleridir (PWM kanal 0 ve 1).
// Yazılım PWM'i (lgpio.tx_servo) Linux zamanlamasına bağlı olduğu için
// darbeler oynar ve servo titrer. Donanım PWM'inde darbeyi çip üretir.
// Kurulum (/boot/firmware/config.txt, sonra reboot):
//   dtoverlay=pwm-2chan,pin=12,func=4,pin2=13,func2=4
const PWM_PERIOD_NS = 20_000_000; // 50 Hz
const PWM_SYSFS = "/sys/class/pwm";

const SOURCES = ["signalr", "webrtc"]; // webrtc: cihazın WebRTC DataChannel'ı (LOCAL / REMOTE_WEBRTC)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// sysfs donanım PWM sürücüsü
// ---------------------------------------------------------------------------

function createSysfsPwm({ chip: chipOverride, sysfs = PWM_SYSFS, fsImpl = fs } = {}) {
  function findChip() {
    if (chipOverride !== undefined) {
      return path.join(sysfs, `pwmchip${chipOverride}`);
    }

    const chips = fsImpl.existsSync(sysfs)
      ? fsImpl.readdirSync(sysfs).filter((name) => name.startsWith("pwmchip"))
      : [];

    // Pi 5: 1f00098000.pwm | Pi 4: fe20c000.pwm | Pi 3 ve öncesi: 3f20c000.pwm / 2020c000.pwm
    // (Pi 5'teki fan PWM'i 1f0009c000.pwm'dir, ona dokunmuyoruz.)
    const chip = chips.find((name) =>
      /(1f00098000|20c000)\.pwm\//.test(fsImpl.realpathSync(path.join(sysfs, name))),
    );

    if (!chip) {
      throw new Error(
        "Donanım PWM bulunamadı. /boot/firmware/config.txt dosyasına " +
          "'dtoverlay=pwm-2chan,pin=12,func=4,pin2=13,func2=4' ekleyip yeniden başlatın. " +
          `(Bulunan: ${chips.join(", ") || "yok"})`,
      );
    }

    return path.join(sysfs, chip);
  }

  async function writeWithRetry(file, value) {
    for (let attempt = 0; ; attempt++) {
      try {
        fsImpl.writeFileSync(file, String(value));
        return;
      } catch (error) {
        // export sonrası dosyalar ve udev izinleri birkaç ms gecikebilir.
        if (attempt >= 20 || !["EACCES", "ENOENT"].includes(error.code)) {
          throw error;
        }
        await sleep(100);
      }
    }
  }

  async function setupChannel(chip, channel) {
    const dir = path.join(chip, `pwm${channel}`);

    if (!fsImpl.existsSync(dir)) {
      fsImpl.writeFileSync(path.join(chip, "export"), String(channel));
    }

    const duty = path.join(dir, "duty_cycle");
    const enable = path.join(dir, "enable");

    await writeWithRetry(path.join(dir, "period"), PWM_PERIOD_NS);
    await writeWithRetry(duty, 0); // ilk açı gelene kadar darbe yok
    await writeWithRetry(enable, 1);

    return { duty, enable, lastDuty: null };
  }

  return {
    findChip,
    setupChannel,
    writeDuty(handle, dutyNs) {
      fsImpl.writeFileSync(handle.duty, String(dutyNs));
    },
    disable(handle) {
      fsImpl.writeFileSync(handle.enable, "0");
    },
  };
}

// ---------------------------------------------------------------------------
// Merkezi servo denetleyicisi
// ---------------------------------------------------------------------------

function parseAngle(value) {
  const angle = typeof value === "string" ? Number.parseFloat(value) : value;

  if (typeof angle !== "number" || !Number.isFinite(angle)) {
    return null;
  }

  return Math.min(180, Math.max(0, angle));
}

function createServoController({
  pwm,
  config,
  logger = console,
  initialSource = "signalr",
  now = () => performance.now(),
}) {
  const SERVO_MIN_US = config.minUs;
  const SERVO_MAX_US = config.maxUs;

  // Y servosu bunun altına inemiyor (alttaki motor engelliyor). Web ve mobil
  // uygulamalar da bu sınırı uyguluyor; burada son bir güvence olarak tutuluyor:
  // eski / hatalı bir istemci daha düşük açı gönderse de servo motora çarpmaz.
  const SERVO_MIN_Y = config.minY;

  // Akıcı hareket: açılar internet üzerinden düzensiz aralıklarla geliyor (bazen
  // birkaçı aynı anda, bazen 50-100 ms boşlukla). Her birini anında yazmak bu
  // düzensizliği servoya aynen yansıtıp "tık tık" yürütüyordu. Gelen açı hedef
  // olur; servo hedefe çok kısa bir yumuşatmayla kayarak gider. Duty ns
  // çözünürlüğünde olduğu için ara açılar (ör. 91.37°) de servoya gider, 1°'lik
  // adımlar da kaybolur. Döngü yalnızca servo hareket ederken çalışır.
  //
  // Hedef her yeni komutta üzerine yazılır (latest-value-wins); eski komutlar
  // kuyrukta birikmez.
  const SMOOTH_TICK_MS = 5;
  // Zaman sabiti (ms): hedefe olan farkın ~%63'ü bu sürede kapanır. Gecikmeye
  // yaklaşık bu kadar ekler. Büyütmek daha yumuşak, küçültmek daha çevik yapar.
  // 0 verilirse yumuşatma kapanır, açı geldiği an yazılır.
  const SMOOTH_TAU_MS = config.smoothMs;
  const SETTLE_DEG = 0.02;
  // Pan (X) servosu bütün tilt düzeneğini taşıdığı için yük altında 1°'lik
  // adımlarda takılıp 2°'lik sıçramalarla gidiyor (ölü bölge). Hareket sürerken
  // komuta hedef yönünde bu kadar öncü pay eklenir, servo her adımda hemen
  // kıpırdar; hedefe varınca pay kalkar. 0 yazılırsa kapanır.
  const KICK_X_DEG = config.kickXDeg;

  let servoX = null;
  let servoY = null;
  let chipPath = null;

  const target = { x: null, y: null };
  const current = { x: null, y: null };
  let smoothTimer = null;
  let lastTickAt = 0;

  let activeSource = initialSource;
  let lastCommand = null; // { source, at }
  const stats = { applied: 0, unchanged: 0, invalid: 0, inactiveSource: {} };

  function setServo(servo, angle) {
    const pulseUs = SERVO_MIN_US + (angle / 180) * (SERVO_MAX_US - SERVO_MIN_US);
    const duty = Math.round(pulseUs * 1000);

    if (duty === servo.lastDuty) {
      return false;
    }

    pwm.writeDuty(servo, duty);
    servo.lastDuty = duty;
    return true;
  }

  function approach(from, to, alpha) {
    if (from === null || SMOOTH_TAU_MS <= 0) return to; // ilk açı: doğrudan git
    const next = from + (to - from) * alpha;
    return Math.abs(to - next) < SETTLE_DEG ? to : next;
  }

  function writeServos() {
    try {
      const kick =
        current.x === target.x ? 0 : Math.sign(target.x - current.x) * KICK_X_DEG;
      setServo(servoX, Math.min(180, Math.max(0, current.x + kick)));
      setServo(servoY, current.y);
    } catch (error) {
      logger.error("PWM yazma hatası:", error.message);
    }
  }

  function smoothTick() {
    const t = performance.now();
    // Gerçek geçen süre kullanılır: zamanlayıcı geç tetiklense de hız aynı kalır.
    const dt = Math.min(t - lastTickAt, 100);
    lastTickAt = t;

    const alpha = 1 - Math.exp(-dt / SMOOTH_TAU_MS);
    current.x = approach(current.x, target.x, alpha);
    current.y = approach(current.y, target.y, alpha);
    writeServos();

    if (current.x === target.x && current.y === target.y) {
      clearInterval(smoothTimer);
      smoothTimer = null;
    }
  }

  function startSmoothing() {
    if (!servoX || !servoY || smoothTimer) return;
    // Yeni hedefe ilk adım beklemeden atılır; geri kalanı döngü tamamlar.
    lastTickAt = performance.now() - SMOOTH_TICK_MS;
    smoothTimer = setInterval(smoothTick, SMOOTH_TICK_MS);
    smoothTick();
  }

  async function init() {
    chipPath = pwm.findChip();
    servoX = await pwm.setupChannel(chipPath, config.channelX);
    servoY = await pwm.setupChannel(chipPath, config.channelY);

    logger.log(
      `Donanım PWM hazır (${path.basename(chipPath)}, ${SERVO_MIN_US}-${SERVO_MAX_US} µs).`,
    );
  }

  // Merkezi hareket fonksiyonu. data: { x, y } (ya da { X, Y }).
  // Dönüş: { ok, changed?, reason? }
  function applyAngles(data, source, { log = true } = {}) {
    if (source !== activeSource) {
      stats.inactiveSource[source] = (stats.inactiveSource[source] ?? 0) + 1;
      return { ok: false, reason: "INACTIVE_SOURCE" };
    }

    const x = parseAngle(data?.x ?? data?.X);
    const y = parseAngle(data?.y ?? data?.Y);

    if (x === null || y === null) {
      stats.invalid++;
      if (log) logger.error("Geçersiz açı:", data);
      return { ok: false, reason: "INVALID_ANGLE" };
    }

    lastCommand = { source, at: now() };

    const finalX = 180 - x;
    const finalY = Math.max(SERVO_MIN_Y, y);

    if (finalX === target.x && finalY === target.y) {
      stats.unchanged++;
      return { ok: true, changed: false };
    }

    if (log) {
      logger.log(`Servo X: ${+finalX.toFixed(1)}° | Servo Y: ${+finalY.toFixed(1)}°`);
    }

    target.x = finalX;
    target.y = finalY;
    stats.applied++;
    startSmoothing();
    return { ok: true, changed: true };
  }

  function setActiveSource(source) {
    if (!SOURCES.includes(source)) {
      throw new Error(`Bilinmeyen servo kaynağı: ${source}`);
    }
    // Kaynak değişince servo son pozisyonunda kalır; hedef sıfırlanmaz.
    activeSource = source;
  }

  function round(value) {
    return value === null ? null : Math.round(value * 100) / 100;
  }

  function getStatus() {
    return {
      ready: Boolean(servoX && servoY),
      activeSource,
      // Servoya giden açılar (X ters çevrilmiş, Y alt sınır uygulanmış).
      target: { x: round(target.x), y: round(target.y) },
      current: { x: round(current.x), y: round(current.y) },
      moving: Boolean(smoothTimer),
      lastCommand: lastCommand
        ? { source: lastCommand.source, ageMs: Math.round(now() - lastCommand.at) }
        : null,
      limits: { min: 0, max: 180, minY: SERVO_MIN_Y, invertX: true },
      stats: { ...stats, inactiveSource: { ...stats.inactiveSource } },
    };
  }

  function shutdown() {
    clearInterval(smoothTimer);
    smoothTimer = null;

    for (const servo of [servoX, servoY]) {
      if (!servo) continue;

      try {
        pwm.disable(servo);
      } catch {
        // kapanırken hata önemli değil
      }
    }
  }

  return {
    init,
    applyAngles,
    setActiveSource,
    getActiveSource: () => activeSource,
    getStatus,
    shutdown,
  };
}

module.exports = { createSysfsPwm, createServoController, parseAngle, SOURCES };
