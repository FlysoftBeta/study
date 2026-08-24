import { createServer, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import {
  AccountSession,
  AuthClient,
  type CaptchaChallenge,
  type CaptchaSeccode,
  ZhixueAuthClient,
} from "../src/index.js";

try { loadEnvFile(); } catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}

const host = "127.0.0.1";
const port = Number(process.env.CHANGYAN_AUTH_PORT ?? 17873);
const sessionPath = resolve(process.env.CHANGYAN_SESSION_PATH ?? ".changyan/account-session.json");
const username = process.env.CHANGYAN_USERNAME;
const password = process.env.CHANGYAN_PASSWORD;
if (!username || !password) throw new Error("CHANGYAN_USERNAME and CHANGYAN_PASSWORD are required");

type State =
  | { status: "starting" }
  | { status: "captcha"; challenge: CaptchaChallenge }
  | { status: "authenticating" }
  | { status: "success"; sessionPath: string; expiresAt?: string }
  | { status: "error"; message: string };

let state: State = { status: "starting" };
let acceptCaptcha: ((value: CaptchaSeccode) => void) | undefined;

const auth = new AuthClient();
const zhixueAuth = new ZhixueAuthClient();
void auth.login({
  username,
  password,
  captchaSolver: async (challenge) => {
    state = { status: "captcha", challenge };
    return new Promise<CaptchaSeccode>((resolveCaptcha) => {
      acceptCaptcha = resolveCaptcha;
    });
  },
}).then(async (result) => {
  const sso = await auth.extendForZhixue(result.sso);
  const zhixue = await zhixueAuth.login(sso);
  await AccountSession.create(sso, result.changyan, zhixue).save(sessionPath);
  state = {
    status: "success",
    sessionPath,
    ...(result.changyan.expiresAt ? { expiresAt: result.changyan.expiresAt } : {}),
  };
}).catch((error: unknown) => {
  state = { status: "error", message: error instanceof Error ? error.message : String(error) };
});

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${host}:${port}`);
  if (request.method === "GET" && url.pathname === "/") {
    return send(response, 200, "text/html; charset=utf-8", PAGE);
  }
  if (request.method === "GET" && url.pathname === "/api/state") {
    return send(response, 200, "application/json", JSON.stringify(state));
  }
  if (request.method === "POST" && url.pathname === "/api/captcha") {
    if (!acceptCaptcha || state.status !== "captcha") {
      return send(response, 409, "application/json", JSON.stringify({ error: "No captcha pending" }));
    }
    try {
      const body = JSON.parse(await readBody(request)) as CaptchaSeccode;
      for (const key of ["captchaOutput", "genTime", "lotNumber", "passToken"] as const) {
        if (!body[key]) throw new Error(`Missing ${key}`);
      }
      const resolveCaptcha = acceptCaptcha;
      acceptCaptcha = undefined;
      state = { status: "authenticating" };
      resolveCaptcha(body);
      return send(response, 200, "application/json", JSON.stringify({ ok: true }));
    } catch (error) {
      return send(response, 400, "application/json", JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }
  return send(response, 404, "text/plain", "Not found");
});

server.listen(port, host, () => {
  console.log(`Changyan browser auth is ready: http://${host}:${port}/`);
  console.log(`Session will be saved to: ${sessionPath}`);
});

async function readBody(request: import("node:http").IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

function send(response: ServerResponse, status: number, type: string, body: string): void {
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

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>畅言登录验证</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #f3f6fa; color: #172033; }
    main { max-width: 560px; margin: 10vh auto; padding: 32px; background: white; border-radius: 18px; box-shadow: 0 12px 40px #17345b18; }
    h1 { margin-top: 0; font-size: 24px; }
    p { color: #58657a; line-height: 1.7; }
    #captcha { min-height: 52px; margin-top: 24px; }
    #start { display: none; margin-top: 20px; width: 100%; border: 0; border-radius: 10px; padding: 14px; background: #246be8; color: white; font-size: 16px; cursor: pointer; }
    #status { margin-top: 20px; padding: 12px 14px; border-radius: 10px; background: #edf3fb; white-space: pre-wrap; }
    .success { background: #e7f7ed !important; color: #176a36; }
    .error { background: #fff0f0 !important; color: #a32727; }
  </style>
  <script src="https://static.geetest.com/v4/gt4.js"></script>
</head>
<body>
<main>
  <h1>畅言登录验证</h1>
  <p>这是本机认证桥接页。账号和密码不会显示在浏览器里；请手动完成下方官方极验。</p>
  <div id="captcha"></div>
  <button id="start" type="button">开始验证</button>
  <div id="status">正在向畅言查询验证码配置…</div>
</main>
<script>
  const statusBox = document.getElementById('status');
  const startButton = document.getElementById('start');
  let initialized = false;
  const setStatus = (text, cls = '') => {
    statusBox.textContent = text;
    statusBox.className = cls;
  };
  async function poll() {
    const state = await fetch('/api/state', { cache: 'no-store' }).then(r => r.json());
    if (state.status === 'captcha' && !initialized) {
      initialized = true;
      setStatus('验证码已加载，请手动完成。');
      initGeetest4({
        captchaId: state.challenge.captchaId,
        challenge: state.challenge.challenge,
        product: 'bind',
        language: 'zho',
        protocol: 'https://',
        apiServers: state.challenge.apiServers,
        staticServers: state.challenge.staticServers,
      }, captcha => {
        captcha.appendTo('#captcha');
        captcha.onReady(() => {
          startButton.style.display = 'block';
          startButton.onclick = () => captcha.showCaptcha();
          setStatus('请点击“开始验证”，然后按极验提示完成。');
        });
        captcha.onError(error => setStatus('极验加载失败：' + JSON.stringify(error), 'error'));
        captcha.onSuccess(async () => {
          const value = captcha.getValidate();
          setStatus('验证成功，正在提交畅言登录…');
          await fetch('/api/captcha', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              captchaOutput: value.captcha_output,
              genTime: value.gen_time,
              lotNumber: value.lot_number,
              passToken: value.pass_token,
            }),
          });
        });
      });
    } else if (state.status === 'authenticating') {
      setStatus('验证码通过，正在执行账号登录和 token 交换…');
    } else if (state.status === 'success') {
      setStatus('认证成功。Session 已保存到：\\n' + state.sessionPath + '\\n有效期至：' + state.expiresAt, 'success');
      return;
    } else if (state.status === 'error') {
      setStatus('认证失败：' + state.message, 'error');
      return;
    }
    setTimeout(poll, 800);
  }
  poll().catch(error => setStatus('本地认证页错误：' + error, 'error'));
</script>
</body>
</html>`;
