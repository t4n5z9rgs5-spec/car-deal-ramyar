import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const outDir = new URL("../docs/screenshots/", import.meta.url);
mkdirSync(outDir, { recursive: true });

const chrome = spawn(
  "google-chrome",
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--remote-debugging-port=9222",
    `--user-data-dir=/tmp/cardeal-chrome-${Date.now()}`,
    "--window-size=390,844",
  ],
  { stdio: "ignore" },
);

await new Promise((resolve) => setTimeout(resolve, 800));
const created = await fetch("http://127.0.0.1:9222/json/new?http://127.0.0.1:8787/", { method: "PUT" });
const page = await created.json();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve);
  ws.addEventListener("error", reject);
});

let seq = 0;
const waiters = new Map();
ws.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.id && waiters.has(message.id)) {
    const { resolve, reject } = waiters.get(message.id);
    waiters.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
  }
});

function send(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waiters.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function shot(name) {
  const result = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = new URL(`${name}.png`, outDir);
  writeFileSync(file, Buffer.from(result.data, "base64"));
  console.log("saved", name);
}

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
});
await send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await new Promise((resolve) => setTimeout(resolve, 800));
await shot("01-login");
await send("Runtime.evaluate", {
  expression: `fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:${JSON.stringify(process.env.CARDEAL_PASSWORD ?? "")}})}).then(r=>r.status)`,
  awaitPromise: true,
});
await send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await new Promise((resolve) => setTimeout(resolve, 4500));
await shot("02-hem");
await send("Runtime.evaluate", {
  expression: `[...document.querySelectorAll('.nav button')].find(b=>b.textContent.includes('Fynd'))?.click()`,
});
await new Promise((resolve) => setTimeout(resolve, 1200));
await shot("02-fynd");
const deal = await send("Runtime.evaluate", {
  expression: `document.querySelector('.card') ? 'yes' : document.body.innerText.slice(0,200)`,
  returnByValue: true,
});
console.log("list", deal.result.value);
await send("Runtime.evaluate", {
  expression: `document.querySelector('.card')?.click()`,
});
await new Promise((resolve) => setTimeout(resolve, 800));
await shot("03-detalj");
await send("Runtime.evaluate", { expression: `document.querySelector('.back')?.click()` });
await new Promise((resolve) => setTimeout(resolve, 500));
await send("Runtime.evaluate", {
  expression: `[...document.querySelectorAll('.segments button')].find(b=>b.textContent.includes('Ej'))?.click()`,
});
await new Promise((resolve) => setTimeout(resolve, 900));
await shot("04-ej-varderade");
await send("Runtime.evaluate", {
  expression: `[...document.querySelectorAll('.nav button')].find(b=>b.textContent.includes('Täckning'))?.click()`,
});
await new Promise((resolve) => setTimeout(resolve, 700));
await shot("05-tackning");
await send("Emulation.setDeviceMetricsOverride", {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
});
await send("Runtime.evaluate", {
  expression: `[...document.querySelectorAll('.nav button')].find(b=>b.textContent.includes('Fynd'))?.click()`,
});
await new Promise((resolve) => setTimeout(resolve, 900));
await shot("06-fynd-desktop");
await send("Runtime.evaluate", {
  expression: `[...document.querySelectorAll('.nav button')].find(b=>b.textContent.includes('Hem'))?.click()`,
});
await new Promise((resolve) => setTimeout(resolve, 2500));
await shot("07-hem-desktop");
ws.close();
chrome.kill();
