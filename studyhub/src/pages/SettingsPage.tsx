import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BookOpenCheck,
  CheckCircle2,
  CircleAlert,
  HardDrive,
  KeyRound,
  LibraryBig,
  LockKeyhole,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { apiCall, errorMessage, managedSessionPaths } from "../lib/api";
import { useSessionStatus } from "../hooks/use-session-status";
import type { SessionStatus } from "../lib/types";
import { useAppStore } from "../store/app-store";
import { Badge, Button, Card, PageHeader, formatDate } from "../components/ui";

interface ChangyanLoginResult {
  changyan: SessionStatus;
  zhixue: SessionStatus;
}

export function SettingsPage() {
  return (
    <div className="page">
      <PageHeader
        eyebrow="设置"
        title="账号与隐私"
        description="只需登录两个账号。StudyHub 会自动建立所需会话，并保存在当前用户的应用数据目录。"
      />

      <div className="settings-layout">
        <div className="settings-main">
          <div className="section-heading section-heading--compact">
            <div><span className="eyebrow">账号登录</span><h2>两个账号，连接三个学习空间</h2></div>
          </div>
          <div className="account-list">
            <ChangyanAccountCard />
            <XinjiaoyuAccountCard />
          </div>
        </div>

        <aside className="settings-aside">
          <Card className="security-card">
            <span className="security-card__icon"><ShieldCheck size={25} /></span>
            <h3>账号密码不会保存</h3>
            <p>密码只用于本次本机登录，成功后立即从表单中清除。界面不会读取会话中的 token。</p>
            <ul>
              <li><LockKeyhole size={15} />账号密码不写入设置或日志</li>
              <li><HardDrive size={15} />会话自动保存到用户数据目录</li>
              <li><KeyRound size={15} />不开放 Session 或 HAR 导入</li>
            </ul>
          </Card>
          <Card className="runtime-card">
            <span className="eyebrow">本机运行</span>
            <h3>无需选择浏览器目录</h3>
            <p>新教育登录所需的 Chromium runtime 与独立 Profile 由 StudyHub 自动管理。当前构建仍要求本机安装 Node.js 20+。</p>
          </Card>
        </aside>
      </div>
    </div>
  );
}

function ChangyanAccountCard() {
  const changyan = useSessionStatus("changyan");
  const zhixue = useSessionStatus("zhixue");
  const queryClient = useQueryClient();
  const setSessionPaths = useAppStore((state) => state.setSessionPaths);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const login = useMutation({
    mutationFn: () => apiCall<ChangyanLoginResult>("changyan", "session.login", { username, password }),
    onSuccess: async () => {
      setPassword("");
      setSessionPaths(await managedSessionPaths());
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["changyan-account"] }),
        queryClient.invalidateQueries({ queryKey: ["changyan"] }),
        queryClient.invalidateQueries({ queryKey: ["zhixue"] }),
      ]);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!login.isPending && username.trim() && password) login.mutate();
  };

  return (
    <Card className="account-card">
      <div className="account-card__header">
        <span className="account-card__icon account-card__icon--blue"><BookOpenCheck size={22} /></span>
        <div className="account-card__title">
          <h3>畅言账号</h3>
          <p>登录一次，同时连接畅言与智学；需要极验时会自动打开验证窗口。</p>
        </div>
        <div className="account-card__services">
          <ConnectionBadge label="畅言" status={changyan} />
          <ConnectionBadge label="智学" status={zhixue} />
        </div>
      </div>

      <form className="credentials-form" onSubmit={submit}>
        <label>
          <span>账号</span>
          <input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="请输入畅言账号" />
        </label>
        <label>
          <span>密码</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="请输入密码" />
        </label>
        <Button type="submit" disabled={login.isPending || !username.trim() || !password}>
          {login.isPending ? <RefreshCw className="spin" size={16} /> : <KeyRound size={16} />}
          {changyan.isSuccess && zhixue.isSuccess ? "重新登录" : "登录并连接"}
        </Button>
      </form>

      {login.isError && <LoginError error={login.error} service="畅言" />}
      <div className="account-card__footer">
        <SessionSummary status={changyan} empty="畅言尚未登录" />
        <SessionSummary status={zhixue} empty="智学会话将由畅言账号自动创建" />
      </div>
    </Card>
  );
}

function XinjiaoyuAccountCard() {
  const status = useSessionStatus("xinjiaoyu");
  const queryClient = useQueryClient();
  const setSessionPaths = useAppStore((state) => state.setSessionPaths);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const login = useMutation({
    mutationFn: () => apiCall<SessionStatus>("xinjiaoyu", "session.login", {
      username,
      password,
      headless: true,
    }),
    onSuccess: async () => {
      setPassword("");
      setSessionPaths(await managedSessionPaths());
      await queryClient.invalidateQueries({ queryKey: ["xinjiaoyu"] });
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!login.isPending && username.trim() && password) login.mutate();
  };

  return (
    <Card className="account-card">
      <div className="account-card__header">
        <span className="account-card__icon account-card__icon--green"><LibraryBig size={22} /></span>
        <div className="account-card__title">
          <h3>新教育账号</h3>
          <p>后台自动启动本机浏览器，完成题库授权与签名会话。</p>
        </div>
        <div className="account-card__services"><ConnectionBadge label="新教育" status={status} /></div>
      </div>

      <form className="credentials-form" onSubmit={submit}>
        <label>
          <span>账号</span>
          <input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="请输入新教育账号" />
        </label>
        <label>
          <span>密码</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="请输入密码" />
        </label>
        <Button type="submit" disabled={login.isPending || !username.trim() || !password}>
          {login.isPending ? <RefreshCw className="spin" size={16} /> : <KeyRound size={16} />}
          {status.isSuccess ? "重新登录" : "登录并连接"}
        </Button>
      </form>

      {login.isError && <LoginError error={login.error} service="新教育" />}
      <div className="account-card__footer account-card__footer--single">
        <SessionSummary status={status} empty="新教育尚未登录" />
      </div>
    </Card>
  );
}

type StatusQuery = ReturnType<typeof useSessionStatus>;

function ConnectionBadge({ label, status }: { label: string; status: StatusQuery }) {
  if (status.isSuccess) {
    return <Badge tone={status.data.expired ? "red" : "green"}>{label} · {status.data.expired ? "已过期" : "已连接"}</Badge>;
  }
  if (status.isError) return <Badge tone="red">{label} · 需重新登录</Badge>;
  return <Badge>{label} · 未连接</Badge>;
}

function SessionSummary({ status, empty }: { status: StatusQuery; empty: string }) {
  if (!status.data) return <span>{empty}</span>;
  const account = status.data.studentName
    || status.data.loginName
    || (status.data.hasCookie ? "授权信息已保存" : "会话已保存");
  const time = status.data.expiresAt
    ? `有效期至 ${formatDate(status.data.expiresAt)}`
    : status.data.capturedAt
      ? `登录于 ${formatDate(status.data.capturedAt)}`
      : "会话格式有效";
  return <span><CheckCircle2 size={14} />{account}<small>{time}</small></span>;
}

function LoginError({ error, service }: { error: unknown; service: string }) {
  const message = errorMessage(error);
  return <div className="field-error"><CircleAlert size={14} /><span>{service}登录失败：{message}</span></div>;
}
