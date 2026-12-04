const express = require("express");
const cors = require("cors");
const QRCode = require("qrcode");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const pino = require("pino");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SESSIONS_ROOT = path.join(__dirname, "auth_sessions");
const INSTANCES_FILE = path.join(__dirname, "instances.json");

if (!fs.existsSync(SESSIONS_ROOT)) fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

// قراءة وحفظ بيانات الشركات
function loadInstances() {
  if (fs.existsSync(INSTANCES_FILE)) {
    return JSON.parse(fs.readFileSync(INSTANCES_FILE, "utf8"));
  }
  return {};
}

function saveInstances() {
  fs.writeFileSync(INSTANCES_FILE, JSON.stringify(instances, null, 2));
}

let instances = loadInstances(); // { id: { instanceId, companyName, apiToken } }
let sessions = {}; // { id: { sock, status, qrDataUrl, phone, stopped } }
let baileysCache = null;

async function getBaileys() {
  if (!baileysCache) {
    baileysCache = await import("@whiskeysockets/baileys");
  }
  return baileysCache;
}

async function startInstance(instanceId) {
  if (!instances[instanceId]) return;

  if (!sessions[instanceId]) {
    sessions[instanceId] = { sock: null, status: "init", qrDataUrl: null, phone: null, stopped: false };
  }
  sessions[instanceId].stopped = false;

  const baileys = await getBaileys();
  const makeWASocket = baileys.makeWASocket || baileys.default?.default || baileys.default;
  const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;

  const authDir = path.join(SESSIONS_ROOT, instanceId);
  if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = [2, 3000, 1015901307];
  }

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: [instances[instanceId].companyName || "WhatsApp API", "Chrome", "1.0.0"]
  });

  sessions[instanceId].sock = sock;
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    if (!instances[instanceId] || sessions[instanceId]?.stopped) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      sessions[instanceId].status = "qr";
      sessions[instanceId].qrDataUrl = await QRCode.toDataURL(qr);
      sessions[instanceId].phone = null;
    }

    if (connection === "open") {
      sessions[instanceId].status = "ready";
      sessions[instanceId].qrDataUrl = null;
      sessions[instanceId].phone = sock.user?.id?.split(":")[0] || "";
      console.log(`✅ [${instances[instanceId].companyName}] Connected: +${sessions[instanceId].phone}`);
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut && !sessions[instanceId]?.stopped;

      sessions[instanceId].status = "init";
      sessions[instanceId].qrDataUrl = null;
      sessions[instanceId].phone = null;

      if (!instances[instanceId]) return;

      if (shouldReconnect) {
        setTimeout(() => startInstance(instanceId), 3000);
      } else if (!sessions[instanceId]?.stopped) {
        if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
        setTimeout(() => startInstance(instanceId), 2000);
      }
    }
  });
}

// تشغيل كل الشركات المحفوظة عند تشغيل السيرفر
Object.keys(instances).forEach((id) => {
  startInstance(id).catch((err) => console.error("Start error:", id, err));
});

// فتح الواجهة
app.get("/", (req, res) => {
  const indexPath = path.join(__dirname, "index.html");
  if (fs.existsSync(indexPath)) return res.sendFile(indexPath);
  res.send("✅ Multi-Company WhatsApp API Server is running!");
});

// 1. جلب جميع الشركات وحالاتها
app.get("/instances", (req, res) => {
  const list = Object.values(instances).map((inst) => {
    const sess = sessions[inst.instanceId] || {};
    return {
      instanceId: inst.instanceId,
      companyName: inst.companyName,
      apiToken: inst.apiToken,
      status: sess.status || "init",
      qrDataUrl: sess.qrDataUrl || null,
      phone: sess.phone || null
    };
  });
  res.json(list);
});

// 2. إضافة شركة / رقم جديد
app.post("/instances", (req, res) => {
  const companyName = String(req.body.companyName || "").trim();
  if (!companyName) {
    return res.status(400).json({ error: "يرجى إدخال اسم الشركة" });
  }

  const instanceId = "comp_" + crypto.randomBytes(4).toString("hex");
  const apiToken = crypto.randomBytes(16).toString("hex");

  instances[instanceId] = { instanceId, companyName, apiToken };
  saveInstances();

  startInstance(instanceId).catch((err) => console.error("New instance error:", err));
  res.json({ success: true, instance: instances[instanceId] });
});

// 3. تجديد Token شركة محددة
app.post("/instances/:instanceId/regenerate-token", (req, res) => {
  const { instanceId } = req.params;
  if (!instances[instanceId]) return res.status(404).json({ error: "الشركة غير موجودة" });

  instances[instanceId].apiToken = crypto.randomBytes(16).toString("hex");
  saveInstances();
  res.json({ success: true, apiToken: instances[instanceId].apiToken });
});

// 4. تسجيل خروج رقم شركة محددة
app.post("/instances/:instanceId/logout", async (req, res) => {
  const { instanceId } = req.params;
  const sess = sessions[instanceId];
  if (!instances[instanceId]) return res.status(404).json({ error: "الشركة غير موجودة" });

  try { if (sess?.sock) await sess.sock.logout(); } catch {}
  const authDir = path.join(SESSIONS_ROOT, instanceId);
  if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });

  sessions[instanceId] = { sock: null, status: "init", qrDataUrl: null, phone: null, stopped: false };
  setTimeout(() => startInstance(instanceId), 1500);
  res.json({ success: true });
});

// 5. حذف شركة بالكامل
app.delete("/instances/:instanceId", async (req, res) => {
  const { instanceId } = req.params;
  if (!instances[instanceId]) return res.status(404).json({ error: "الشركة غير موجودة" });

  if (sessions[instanceId]) {
    sessions[instanceId].stopped = true;
    try { if (sessions[instanceId].sock) sessions[instanceId].sock.end(); } catch {}
    delete sessions[instanceId];
  }

  delete instances[instanceId];
  saveInstances();

  const authDir = path.join(SESSIONS_ROOT, instanceId);
  if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });

  res.json({ success: true });
});

// 6. الـ API الخاص بإرسال الرسائل لأي شركة عبر Instance ID الخاص بها
app.post("/api/:instanceId/messages/chat", async (req, res) => {
  const { instanceId } = req.params;
  const { token, to, body } = req.body;

  const inst = instances[instanceId];
  const sess = sessions[instanceId];

  if (!inst || token !== inst.apiToken) {
    return res.status(401).json({ sent: "false", error: "بيانات المصادقة غير صحيحة" });
  }
  if (!sess || sess.status !== "ready" || !sess.sock) {
    return res.status(400).json({ sent: "false", error: `واتساب (${inst.companyName}) غير متصل` });
  }
  if (!to || !body) {
    return res.status(400).json({ sent: "false", error: "أدخل الرقم ونص الرسالة" });
  }

  try {
    const cleanNumber = String(to).replace(/\D/g, "");
    await sess.sock.sendMessage(`${cleanNumber}@s.whatsapp.net`, { text: body });
    res.json({ sent: "true", company: inst.companyName, to: cleanNumber });
  } catch (err) {
    res.status(500).json({ sent: "false", error: err.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Multi-Company WhatsApp Server running on port ${PORT}`);
});
