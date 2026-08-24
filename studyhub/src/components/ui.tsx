import type { ButtonHTMLAttributes, PropsWithChildren, ReactNode } from "react";
import clsx from "clsx";
import { AlertCircle, Inbox, LoaderCircle } from "lucide-react";
import { errorMessage } from "../lib/api";

export function Button({
  variant = "primary",
  size = "medium",
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "small" | "medium";
}) {
  return <button className={clsx("button", `button--${variant}`, `button--${size}`, className)} {...props} />;
}

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow: string;
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
    </header>
  );
}

export function Card({ children, className }: PropsWithChildren<{ className?: string }>) {
  return <section className={clsx("card", className)}>{children}</section>;
}

export function Badge({ children, tone = "neutral" }: PropsWithChildren<{ tone?: "neutral" | "blue" | "green" | "amber" | "red" }>) {
  return <span className={clsx("badge", `badge--${tone}`)}>{children}</span>;
}

export function Loading({ label = "正在读取数据…" }: { label?: string }) {
  return (
    <div className="state-panel state-panel--compact">
      <LoaderCircle className="spin" size={20} />
      <span>{label}</span>
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="state-panel state-panel--error">
      <AlertCircle size={22} />
      <div>
        <strong>暂时无法完成请求</strong>
        <p>{errorMessage(error)}</p>
      </div>
      {retry && <Button variant="secondary" size="small" onClick={retry}>重试</Button>}
    </div>
  );
}

export function EmptyState({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <div className="empty-state__icon"><Inbox size={24} /></div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}

export function SessionRequired({ onConfigure }: { onConfigure: () => void }) {
  return (
    <Card>
      <EmptyState
        title="请先登录账号"
        description="前往账号设置输入用户名和密码。登录会话会自动保存在本机应用数据目录。"
        action={<Button onClick={onConfigure}>前往账号设置</Button>}
      />
    </Card>
  );
}

export function formatDate(value?: number | string): string {
  if (!value) return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatBytes(value?: number): string {
  if (value === undefined) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}
