const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data");
const STORE_FILE = path.join(DATA_DIR, "cmcc-credential.json");

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readCredential() {
  try {
    if (!fs.existsSync(STORE_FILE)) return null;
    const raw = fs.readFileSync(STORE_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeCredential(payload) {
  ensureDir();
  fs.writeFileSync(STORE_FILE, JSON.stringify(payload, null, 2), "utf8");
}

function clearCredential() {
  try {
    if (fs.existsSync(STORE_FILE)) fs.unlinkSync(STORE_FILE);
  } catch (_) {
    // ignore
  }
}

function maskAuth(auth) {
  const s = String(auth || "");
  if (!s) return "";
  if (s.length <= 16) return `${s.slice(0, 4)}...`;
  return `${s.slice(0, 8)}...${s.slice(-8)}`;
}

module.exports = {
  readCredential,
  writeCredential,
  clearCredential,
  maskAuth,
};

