import { useMutation, useQuery } from "@tanstack/react-query";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  BarChart3,
  BookOpenCheck,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  RefreshCw,
  X,
} from "lucide-react";
import { useState } from "react";
import { apiCall } from "../lib/api";
import type { Homework, HomeworkDetails, HomeworkPage } from "../lib/types";
import { useAppStore } from "../store/app-store";
import { Badge, Button, Card, EmptyState, ErrorState, formatBytes, formatDate, Loading, PageHeader, SessionRequired } from "../components/ui";

export function ZhixuePage() {
  const sessionPath = useAppStore((state) => state.sessionPaths.zhixue);
  const setAppPage = useAppStore((state) => state.setPage);
  const [bucket, setBucket] = useState<"active" | "completed">("active");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string>();

  const homeworks = useQuery({
    queryKey: ["zhixue", "homeworks", sessionPath, bucket, page],
    queryFn: () => apiCall<HomeworkPage>("zhixue", "homeworks.page", {
      sessionPath,
      query: { bucket, page, pageSize: 10 },
    }),
    enabled: Boolean(sessionPath),
    retry: false,
  });

  const details = useQuery({
    queryKey: ["zhixue", "homework", sessionPath, selectedId],
    queryFn: () => apiCall<HomeworkDetails>("zhixue", "homeworks.details", { sessionPath, homeworkId: selectedId }),
    enabled: Boolean(sessionPath && selectedId),
    retry: false,
  });

  const download = useMutation({
    mutationFn: async (homeworkId: string) => {
      const directory = await open({ directory: true, multiple: false, title: "选择附件保存目录" });
      if (!directory) return undefined;
      return apiCall<Array<{ path: string }>>("zhixue", "homeworks.downloadAttachments", {
        sessionPath,
        homeworkId,
        outputDirectory: directory,
      });
    },
  });

  if (!sessionPath) {
    return <div className="page"><PageHeader eyebrow="智学" title="作业与报告" description="查看作业安排、提交状态、成绩报告和随附资料。" /><SessionRequired onConfigure={() => setAppPage("settings")} /></div>;
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="智学"
        title="作业与报告"
        description="从进行中任务到完成报告，保留每一步需要的信息。"
        actions={<Button variant="secondary" onClick={() => homeworks.refetch()}><RefreshCw size={16} />刷新</Button>}
      />

      <div className="tab-row">
        <div className="segmented segmented--large">
          <button className={bucket === "active" ? "active" : ""} onClick={() => { setBucket("active"); setPage(1); }}>进行中</button>
          <button className={bucket === "completed" ? "active" : ""} onClick={() => { setBucket("completed"); setPage(1); }}>已完成</button>
        </div>
        {homeworks.data && <span className="result-count">共 {homeworks.data.totalItems} 项</span>}
      </div>

      {homeworks.isLoading && <Loading label="正在同步智学作业…" />}
      {homeworks.isError && <ErrorState error={homeworks.error} retry={() => homeworks.refetch()} />}
      {homeworks.data && !homeworks.data.items.length && <Card><EmptyState title="这里暂时没有作业" description={bucket === "active" ? "很好，目前没有需要处理的新任务。" : "完成后的作业会出现在这里。"} /></Card>}

      <div className="homework-grid">
        {homeworks.data?.items.map((homework) => <HomeworkCard key={homework.id} homework={homework} onOpen={() => setSelectedId(homework.id)} />)}
      </div>

      {homeworks.data && homeworks.data.totalPages > 1 && (
        <div className="pagination pagination--standalone">
          <span>第 {homeworks.data.page} / {homeworks.data.totalPages} 页</span>
          <div>
            <Button variant="secondary" size="small" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}><ChevronLeft size={16} />上一页</Button>
            <Button variant="secondary" size="small" disabled={page >= homeworks.data.totalPages} onClick={() => setPage((value) => value + 1)}>下一页<ChevronRight size={16} /></Button>
          </div>
        </div>
      )}

      {selectedId && (
        <div className="drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedId(undefined); }}>
          <aside className="detail-drawer detail-drawer--wide">
            <div className="detail-drawer__header">
              <div><span className="eyebrow">作业详情</span><h2>{details.data?.metadata.title ?? "正在读取…"}</h2></div>
              <button className="icon-button" onClick={() => setSelectedId(undefined)} aria-label="关闭"><X size={19} /></button>
            </div>
            {details.isLoading && <Loading label="正在汇总题目、报告与附件…" />}
            {details.isError && <ErrorState error={details.error} retry={() => details.refetch()} />}
            {details.data && (
              <div className="detail-drawer__content">
                <div className="detail-stats">
                  <div><span>状态</span><strong>{details.data.metadata.state?.name ?? (details.data.metadata.state?.submitted ? "已提交" : "进行中")}</strong></div>
                  <div><span>题目</span><strong>{details.data.details.questions.length}</strong></div>
                  <div><span>成绩</span><strong>{details.data.metadata.score ?? details.data.report?.studentScore ?? "—"}<small>{details.data.metadata.totalScore ? ` / ${details.data.metadata.totalScore}` : ""}</small></strong></div>
                </div>

                <section className="detail-section">
                  <h3><CalendarClock size={17} />任务信息</h3>
                  <dl className="metadata-list">
                    <div><dt>学科</dt><dd>{details.data.metadata.subject?.name ?? "—"}</dd></div>
                    <div><dt>类型</dt><dd>{details.data.metadata.type?.name ?? "—"}</dd></div>
                    <div><dt>开始</dt><dd>{formatDate(details.data.metadata.startsAt)}</dd></div>
                    <div><dt>截止</dt><dd>{formatDate(details.data.metadata.endsAt)}</dd></div>
                  </dl>
                </section>

                {details.data.report && (
                  <section className="detail-section">
                    <h3><BarChart3 size={17} />学习报告</h3>
                    <div className="report-strip">
                      <div><span>得分率</span><strong>{details.data.report.scoreRate !== undefined ? `${Math.round(details.data.report.scoreRate * (details.data.report.scoreRate <= 1 ? 100 : 1))}%` : "—"}</strong></div>
                      <div><span>班级排名</span><strong>{details.data.report.rank ?? "—"}</strong></div>
                      <div><span>报告类型</span><strong>{details.data.report.kind === "spoken" ? "口语" : "常规"}</strong></div>
                    </div>
                  </section>
                )}

                <section className="detail-section">
                  <div className="detail-section__heading"><h3><FileText size={17} />附件</h3><span>{details.data.attachments.length} 个文件</span></div>
                  {details.data.attachments.length ? details.data.attachments.map((attachment, index) => (
                    <div className="attachment-row" key={attachment.id ?? `${attachment.name}-${index}`}>
                      <span className="file-icon"><FileText size={18} /></span>
                      <div><strong>{attachment.name}</strong><small>{attachment.extension?.toUpperCase() || "文件"} · {formatBytes(attachment.sizeBytes)}</small></div>
                    </div>
                  )) : <p className="muted">这项作业没有附件。</p>}
                </section>

                {download.data && <div className="success-note">已下载 {download.data.length} 个附件。</div>}
                {download.isError && <ErrorState error={download.error} />}
                <div className="drawer-actions">
                  {details.data.h5Page && <Button variant="secondary" onClick={() => openUrl(details.data!.h5Page!.url)}><ExternalLink size={16} />打开官方 H5</Button>}
                  <Button disabled={!details.data.attachments.length || download.isPending} onClick={() => download.mutate(selectedId)}><Download size={16} />下载全部附件</Button>
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

function HomeworkCard({ homework, onOpen }: { homework: Homework; onOpen: () => void }) {
  const submitted = homework.state?.submitted || homework.state?.bucket === "completed";
  return (
    <button className="homework-card" onClick={onOpen}>
      <div className="homework-card__top">
        <span className="subject-icon"><BookOpenCheck size={19} /></span>
        <Badge tone={submitted ? "green" : "amber"}>{homework.state?.name ?? (submitted ? "已完成" : "进行中")}</Badge>
      </div>
      <div className="homework-card__body">
        <span className="eyebrow">{homework.subject?.name ?? "作业"}</span>
        <h3>{homework.title}</h3>
        <p>{homework.description || homework.type?.name || "查看题目、作答情况与附件"}</p>
      </div>
      <div className="homework-card__footer">
        <span><CalendarClock size={14} />{submitted ? `提交于 ${formatDate(homework.submittedAt)}` : `截止 ${formatDate(homework.endsAt)}`}</span>
        {homework.score !== undefined && <strong>{homework.score}{homework.totalScore ? ` / ${homework.totalScore}` : ""}</strong>}
      </div>
    </button>
  );
}
