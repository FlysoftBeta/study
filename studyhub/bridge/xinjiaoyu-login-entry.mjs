import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { BrowserRuntime } from "../../lib/xinjiaoyu/dist/browser-runtime.js";
import { BrowserAuthClient } from "../../lib/xinjiaoyu/dist/browser-auth-client.js";

async function createRuntime(input, headless) {
  const runtimeOptions = {
    userDataDir: input.userDataDir,
    headless,
  };
  return input.runtimeManifest
    ? BrowserRuntime.fromManifest(input.runtimeManifest, runtimeOptions)
    : BrowserRuntime.initialize({
      ...runtimeOptions,
      executablePath: input.executablePath,
    });
}

export async function loginWithBrowser(input) {
  const runtime = await createRuntime(input, input.headless !== false);
  const session = await new BrowserAuthClient(runtime).login({
    username: input.username,
    password: input.password,
  });
  return session.toJSON();
}

export async function solveChangyanCaptcha(input) {
  const runtime = await createRuntime(input, false);
  const submitToken = randomBytes(24).toString("hex");
  const submitPath = `/captcha/${submitToken}`;
  let finish;
  let fail;
  let settled = false;

  const result = new Promise((resolve, reject) => {
    finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
  });
  void result.catch(() => undefined);

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/") {
      send(response, 200, "text/html; charset=utf-8", captchaPage(input.challenge, submitPath));
      return;
    }
    if (request.method === "POST" && url.pathname === submitPath) {
      try {
        const value = JSON.parse(await readBody(request));
        const seccode = validateSeccode(value);
        send(response, 200, "application/json", JSON.stringify({ ok: true }));
        finish(seccode);
      } catch (error) {
        send(response, 400, "application/json", JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }
    send(response, 404, "text/plain; charset=utf-8", "Not found");
  });

  let browser;
  const timeout = setTimeout(() => fail(new Error("极验等待超时，请重新登录。")), 5 * 60_000);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无法启动本机极验页面");

    browser = await runtime.launch();
    browser.once("disconnected", () => fail(new Error("极验窗口已关闭，登录已取消。")));
    const page = await runtime.createPage(browser);
    await page.goto(`http://127.0.0.1:${address.port}/`, {
      waitUntil: "domcontentloaded",
      timeout: 15_000,
    });
    const seccode = await result;
    await new Promise((resolve) => setTimeout(resolve, 600));
    return seccode;
  } finally {
    clearTimeout(timeout);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    await browser?.close().catch(() => undefined);
  }
}

function validateSeccode(value) {
  if (!value || typeof value !== "object") throw new Error("极验返回值格式无效");
  const output = {};
  for (const key of ["captchaOutput", "genTime", "lotNumber", "passToken"]) {
    if (typeof value[key] !== "string" || !value[key]) throw new Error(`极验返回值缺少 ${key}`);
    output[key] = value[key];
  }
  return output;
}

async function readBody(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 64 * 1024) throw new Error("极验返回值过大");
  }
  return body;
}

function send(response, status, type, body) {
  response.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "content-security-policy": [
      "default-src 'self' https:",
      "script-src 'self' 'unsafe-inline' https:",
      "style-src 'self' 'unsafe-inline' https:",
      "img-src 'self' data: blob: https:",
      "connect-src 'self' https:",
      "frame-src https:",
    ].join("; "),
  });
  response.end(body);
}

function captchaPage(challenge, submitPath) {
  const challengeJson = JSON.stringify(challenge).replaceAll("<", "\\u003c");
  const submitPathJson = JSON.stringify(submitPath);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>StudyHub · 畅言安全验证</title>
  <style>
    * { box-sizing: border-box; }
    body { min-height: 100vh; margin: 0; padding: 48px 20px; font-family: system-ui, sans-serif; color: #1f2933; background: #f4f7f8; }
    main { width: min(520px, 100%); margin: 5vh auto; padding: 32px; border: 1px solid #e2e8eb; border-radius: 18px; background: white; box-shadow: 0 18px 50px #17345b18; }
    .eyebrow { color: #2a6f97; font-size: 11px; font-weight: 700; letter-spacing: .12em; }
    h1 { margin: 8px 0 10px; font-size: 25px; }
    p { margin: 0; color: #687986; font-size: 14px; line-height: 1.7; }
    #captcha { min-height: 54px; margin-top: 26px; }
    #start { display: none; width: 100%; margin-top: 18px; padding: 13px; border: 0; border-radius: 10px; color: white; background: #173f5f; font-size: 15px; font-weight: 600; cursor: pointer; }
    #status { margin-top: 18px; padding: 12px 14px; border-radius: 10px; color: #476274; background: #edf3f6; font-size: 13px; line-height: 1.55; }
    #status.success { color: #176a43; background: #e7f5ee; }
    #status.error { color: #a33b3b; background: #fcecec; }
  </style>
  <script src="https://static.geetest.com/v4/gt4.js"></script>
</head>
<body>
  <main>
    <div class="eyebrow">STUDYHUB · 本机验证</div>
    <h1>完成畅言安全验证</h1>
    <p>账号和密码不会显示在此窗口。请完成下方官方极验，验证通过后登录会自动继续。</p>
    <div id="captcha"></div>
    <button id="start" type="button">开始验证</button>
    <div id="status">正在加载官方极验…</div>
  </main>
  <script>
    const challenge = ${challengeJson};
    const submitPath = ${submitPathJson};
    const statusBox = document.getElementById('status');
    const startButton = document.getElementById('start');
    const setStatus = (text, className = '') => {
      statusBox.textContent = text;
      statusBox.className = className;
    };
    const fail = error => setStatus('验证失败：' + (error?.message || JSON.stringify(error)), 'error');
    if (typeof initGeetest4 !== 'function') {
      setStatus('官方极验脚本加载失败，请检查网络后重新登录。', 'error');
    } else {
      initGeetest4({
        captchaId: challenge.captchaId,
        challenge: challenge.challenge,
        product: 'bind',
        language: 'zho',
        protocol: 'https://',
        apiServers: challenge.apiServers,
        staticServers: challenge.staticServers,
      }, captcha => {
        captcha.appendTo('#captcha');
        captcha.onReady(() => {
          startButton.style.display = 'block';
          startButton.onclick = () => captcha.showCaptcha();
          setStatus('请点击“开始验证”，然后按照提示完成操作。');
        });
        captcha.onError(fail);
        captcha.onSuccess(async () => {
          try {
            const value = captcha.getValidate();
            setStatus('验证成功，正在继续登录…', 'success');
            const response = await fetch(submitPath, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                captchaOutput: value.captcha_output,
                genTime: value.gen_time,
                lotNumber: value.lot_number,
                passToken: value.pass_token,
              }),
            });
            if (!response.ok) throw new Error((await response.json()).error || '提交失败');
          } catch (error) {
            fail(error);
          }
        });
      });
    }
  </script>
</body>
</html>`;
}
