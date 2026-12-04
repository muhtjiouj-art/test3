const express = require("express");
const cors = require("cors");
const QRCode = require("qrcode");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
app.use(cors());
app.use(express.json());

// تقديم الواجهة الأمامية من مجلد public
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const AUTH_DIR = path.join(__dirname, "auth_info");
const CONFIG_FILE = path.join(__dirname, "api_config.json");

// حفظ وقراءة بيانات الـ Instance والـ Token حتى لا تتغير عند إعادة التشغيل
function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  }
  const initial = {
    instanceId: "inst_" + crypto.randomBytes(4).toString("hex"),
    apiToken: crypto.randomBytes(16).toString("hex")
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(initial, null, 2));
  return initial;
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

let apiConfig = loadConfig();
let sock = null;
let waState = {
  status: "init", // init | qr | ready
  qrDataUrl: null,
  phone: null
};

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["WhatsApp API Gateway", "Chrome", "1.0.0"]
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      waState.status = "qr";
      waState.qrDataUrl = await QRCode.toDataURL(qr);
      waState.phone = null;
    }

    if (connection === "open") {
      waState.status = "ready";
      waState.qrDataUrl = null;
      waState.phone = sock.user?.id?.split(":")[0] || "";
      console.log("✅ WhatsApp Connected:", waState.phone);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      waState.status = "init";
      waState.qrDataUrl = null;
      waState.phone = null;

      if (shouldReconnect) {
        console.log("🔄 Reconnecting WhatsApp...");
        setTimeout(startWhatsApp, 3000);
      } else {
        console.log("🚪 Logged out. Clearing auth...");
        if (fs.existsSync(AUTH_DIR)) {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }
        setTimeout(startWhatsApp, 2000);
      }
    }
  });
}

// 1. فحص الحالة والـ QR
app.get("/status", (req, res) => {
  res.json({
    status: waState.status,
    qrDataUrl: waState.qrDataUrl,
    phone: waState.phone,
    instanceId: apiConfig.instanceId,
    apiToken: apiConfig.apiToken
  });
});

// 2. إرسال الرسائل عبر الـ API
app.post("/api/:instanceId/messages/chat", async (req, res) => {
  const { instanceId } = req.params;
  const { token, to, body } = req.body;

  if (instanceId !== apiConfig.instanceId || token !== apiConfig.apiToken) {
    return res.status(401).json({ sent: "false", error: "بيانات المصادقة (Instance ID أو Token) غير صحيحة" });
  }

  if (waState.status !== "ready" || !sock) {
    return res.status(400).json({ sent: "false", error: "جهاز الواتساب غير متصل حالياً" });
  }

  if (!to || !body) {
    return res.status(400).json({ sent: "false", error: "يرجى إرسال رقم الهاتف ونص الرسالة" });
  }

  try {
    const cleanNumber = String(to).replace(/\D/g, "");
    const jid = `${cleanNumber}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: body });
    res.json({ sent: "true", to: cleanNumber });
  } catch (err) {
    res.status(500).json({ sent: "false", error: err.message });
  }
});

// 3. تجديد الـ Token
app.post("/regenerate-token", (req, res) => {
  apiConfig.apiToken = crypto.randomBytes(16).toString("hex");
  saveConfig(apiConfig);
  res.json({ success: true, apiToken: apiConfig.apiToken });
});

// 4. تسجيل الخروج
app.post("/logout", async (req, res) => {
  try {
    if (sock) await sock.logout();
  } catch (e) {}
  if (fs.existsSync(AUTH_DIR)) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  }
  waState = { status: "init", qrDataUrl: null, phone: null };
  setTimeout(startWhatsApp, 1500);
  res.json({ success: true });
});

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  startWhatsApp();
});