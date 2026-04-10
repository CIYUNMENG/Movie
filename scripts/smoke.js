const { startServer } = require("../server");

async function run() {
  const server = startServer(0);
  const port = await new Promise((resolve, reject) => {
    server.once("listening", () => {
      resolve(server.address().port);
    });
    server.once("error", reject);
  });

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`);
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(`health check failed: ${JSON.stringify(data)}`);
    }
    console.log(`smoke ok: port=${port}, model=${data.model}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error(`smoke failed: ${err.message}`);
  process.exit(1);
});
