// REMOTE mod kamera yayını (VDO.Ninja / WebRTC) için ince sarmalayıcı.
//
// Asıl yayın mantığı değiştirilmeden camera.js içinde duruyor: server.js'in
// fork ettiği bir alt süreç, izleyici varken FFmpeg'i açıp VDO.Ninja'ya
// WebRTC ile yayın yapar. Bu sarmalayıcı yalnızca o alt süreci başlatır /
// durdurur ve durumunu raporlar; böylece LOCAL moda geçerken kamera
// güvenli şekilde serbest bırakılabilir.

function createRemoteCamera({ cameraModule = () => require("../camera"), logger = console } = {}) {
  let handle = null;
  let startedAt = null;

  function start() {
    if (handle) return;
    try {
      handle = cameraModule().start();
      startedAt = Date.now();
    } catch (error) {
      handle = null;
      logger.error("[Kamera] VDO.Ninja yayını başlatılamadı:", error.message);
    }
  }

  async function stop() {
    const current = handle;
    handle = null;
    startedAt = null;
    if (!current) return;
    try {
      await current.stop();
    } catch (error) {
      logger.error("[Kamera] VDO.Ninja yayını durdurulurken hata:", error.message);
    }
  }

  function status() {
    return {
      transport: "WEBRTC_VDO_NINJA",
      enabled: Boolean(handle),
      workerRunning: handle?.isRunning ? handle.isRunning() : Boolean(handle),
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
    };
  }

  return { start, stop, status, isActive: () => Boolean(handle) };
}

module.exports = { createRemoteCamera };
