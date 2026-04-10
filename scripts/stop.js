const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

function getPort() {
  const envPath = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return 20500;
  const raw = fs.readFileSync(envPath, "utf8");
  const line = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.startsWith("PORT="));
  if (!line) return 20500;
  const p = Number(line.slice("PORT=".length).trim());
  return Number.isFinite(p) && p > 0 ? p : 20500;
}

function findPidsByPort(port) {
  const output = execSync(`netstat -ano | findstr :${port}`, { encoding: "utf8" });
  const pids = new Set();
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes("LISTENING")) continue;
    const parts = line.trim().split(/\s+/);
    const pid = parts[parts.length - 1];
    if (pid && /^\d+$/.test(pid)) pids.add(pid);
  }
  return Array.from(pids);
}

function stop() {
  const port = getPort();
  let pids = [];
  try {
    pids = findPidsByPort(port);
  } catch (_) {
    console.log(`未检测到端口 ${port} 的监听进程`);
    return;
  }

  if (!pids.length) {
    console.log(`端口 ${port} 没有可停止的监听进程`);
    return;
  }

  for (const pid of pids) {
    try {
      execSync(`taskkill /PID ${pid} /F`, { stdio: "ignore" });
      console.log(`已停止 PID=${pid} (PORT=${port})`);
    } catch (err) {
      console.log(`停止 PID=${pid} 失败: ${err.message}`);
    }
  }
}

stop();
