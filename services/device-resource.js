// Kamera aygıtını (/dev/video0) hangi süreçlerin açık tuttuğunu bulur.
//
// Linux'ta /proc/<pid>/fd altındaki sembolik bağlar taranır. Yalnızca bu
// sürecin okuma izni olan süreçler (aynı kullanıcı ya da root) görülebilir;
// başka kullanıcıya ait bir süreç kamerayı tutuyorsa FFmpeg açılışta
// "Device or resource busy" hatası verir ve bu hata ayrıca raporlanır.
// Bu modül HİÇBİR süreci sonlandırmaz; yalnızca raporlar.

const fs = require("node:fs");
const path = require("node:path");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findDeviceHolders(
  device,
  { procRoot = "/proc", platform = process.platform, excludePids = [process.pid] } = {},
) {
  if (platform !== "linux") {
    return { supported: false, holders: [] };
  }

  let target;
  try {
    target = await fs.promises.realpath(device);
  } catch {
    return { supported: true, missing: true, holders: [] };
  }

  let entries;
  try {
    entries = await fs.promises.readdir(procRoot);
  } catch {
    return { supported: false, holders: [] };
  }

  const holders = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (excludePids.includes(pid)) continue;

    const fdDir = path.join(procRoot, entry, "fd");
    let fds;
    try {
      fds = await fs.promises.readdir(fdDir);
    } catch {
      continue; // izin yok ya da süreç bitti
    }

    for (const fd of fds) {
      let link;
      try {
        link = await fs.promises.readlink(path.join(fdDir, fd));
      } catch {
        continue;
      }
      if (link === target || link === device) {
        let name = null;
        try {
          name = (await fs.promises.readFile(path.join(procRoot, entry, "comm"), "utf8")).trim();
        } catch {
          // önemli değil
        }
        holders.push({ pid, name });
        break;
      }
    }
  }

  return { supported: true, holders };
}

// Aygıt serbest kalana kadar (ya da süre dolana kadar) bekler.
async function waitForDeviceRelease(
  device,
  { timeoutMs = 3000, intervalMs = 200, find = findDeviceHolders } = {},
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await find(device);
    if (!result.supported) {
      return { released: null, verified: false, holders: [] };
    }
    if (result.holders.length === 0) {
      return { released: true, verified: true, holders: [] };
    }
    if (Date.now() >= deadline) {
      return { released: false, verified: true, holders: result.holders };
    }
    await sleep(intervalMs);
  }
}

module.exports = { findDeviceHolders, waitForDeviceRelease };
