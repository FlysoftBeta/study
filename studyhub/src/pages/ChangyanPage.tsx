import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { open } from "@tauri-apps/plugin-dialog";
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  File,
  FileText,
  Filter,
  RefreshCw,
  Search,
  UserRound,
  X,
} from "lucide-react";
import { apiCall } from "../lib/api";
import type { StudyMaterial, StudyPage, StudySubject } from "../lib/types";
import { useAppStore } from "../store/app-store";
import { Badge, Button, Card, EmptyState, ErrorState, formatBytes, formatDate, Loading, PageHeader, SessionRequired } from "../components/ui";

type MaterialDetails = {
  metadata: StudyMaterial;
  preview?: Record<string, unknown>;
  remoteMd5?: string;
  downloadUrl?: string;
};

const materialTypes = [
  ["all", "全部类型"],
  ["courseware", "课件"],
  ["document", "文档"],
  ["video", "视频"],
  ["audio", "音频"],
  ["image", "图片"],
  ["other", "其他"],
] as const;

export function ChangyanPage() {
  const sessionPath = useAppStore((state) => state.sessionPaths.changyan);
  const setPage = useAppStore((state) => state.setPage);
  const [subjectCode, setSubjectCode] = useState("");
  const [state, setState] = useState<"pending" | "learned">("pending");
  const [type, setType] = useState("all");
  const [page, setPageNumber] = useState(1);
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string>();

  const subjects = useQuery({
    queryKey: ["changyan", "subjects", sessionPath],
    queryFn: () => apiCall<StudySubject[]>("changyan", "subjects.list", { sessionPath }),
    enabled: Boolean(sessionPath),
    retry: false,
  });

  useEffect(() => {
    if (!subjectCode && subjects.data?.[0]) setSubjectCode(subjects.data[0].code);
  }, [subjectCode, subjects.data]);

  const materials = useQuery({
    queryKey: ["changyan", "materials", sessionPath, subjectCode, state, type, page],
    queryFn: () => apiCall<StudyPage>("changyan", "materials.page", {
      sessionPath,
      subjectCode,
      query: { state, type, page },
    }),
    enabled: Boolean(sessionPath && subjectCode),
    retry: false,
  });

  const details = useQuery({
    queryKey: ["changyan", "material", sessionPath, selectedId],
    queryFn: () => apiCall<MaterialDetails>("changyan", "materials.details", {
      sessionPath,
      materialId: selectedId,
    }),
    enabled: Boolean(sessionPath && selectedId),
    retry: false,
  });

  const download = useMutation({
    mutationFn: async (materialId: string) => {
      const directory = await open({ directory: true, multiple: false, title: "选择资料保存目录" });
      if (!directory) return undefined;
      return apiCall<{ path: string; verified: boolean; bytes: number }>("changyan", "materials.download", {
        sessionPath,
        materialId,
        outputDirectory: directory,
      });
    },
  });

  const visibleItems = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    if (!query) return materials.data?.items ?? [];
    return (materials.data?.items ?? []).filter((item) =>
      [item.name, item.sharedBy?.name, item.extension].some((value) => value?.toLocaleLowerCase().includes(query)),
    );
  }, [materials.data, search]);

  if (!sessionPath) {
    return <div className="page"><PageHeader eyebrow="畅言" title="班级资料" description="集中查找、预览和下载老师分享的学习资料。" /><SessionRequired onConfigure={() => setPage("settings")} /></div>;
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="畅言"
        title="班级资料"
        description="按学科和学习状态整理课件；下载后自动校验文件完整性。"
        actions={<Button variant="secondary" onClick={() => { subjects.refetch(); materials.refetch(); }}><RefreshCw size={16} />刷新</Button>}
      />

      <Card className="toolbar-card">
        <div className="segmented" aria-label="学习状态">
          <button className={state === "pending" ? "active" : ""} onClick={() => { setState("pending"); setPageNumber(1); }}>待学习</button>
          <button className={state === "learned" ? "active" : ""} onClick={() => { setState("learned"); setPageNumber(1); }}>已学习</button>
        </div>
        <label className="select-control">
          <span>学科</span>
          <select value={subjectCode} onChange={(event) => { setSubjectCode(event.target.value); setPageNumber(1); }}>
            {subjects.data?.map((subject) => <option value={subject.code} key={subject.code}>{subject.name}</option>)}
          </select>
        </label>
        <label className="select-control">
          <Filter size={15} />
          <select value={type} onChange={(event) => { setType(event.target.value); setPageNumber(1); }}>
            {materialTypes.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        <label className="search-control">
          <Search size={16} />
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="筛选当前页资料" />
        </label>
      </Card>

      {subjects.isError && <ErrorState error={subjects.error} retry={() => subjects.refetch()} />}
      {materials.isLoading && <Loading label="正在整理班级资料…" />}
      {materials.isError && <ErrorState error={materials.error} retry={() => materials.refetch()} />}

      {materials.data && (
        <Card className="data-card">
          <div className="data-card__header">
            <div><strong>{subjects.data?.find((item) => item.code === subjectCode)?.name ?? "资料"}</strong><span>共 {materials.data.total} 项</span></div>
            <Badge tone={state === "pending" ? "amber" : "green"}>{state === "pending" ? "待学习" : "已学习"}</Badge>
          </div>
          {visibleItems.length ? (
            <div className="material-list">
              {visibleItems.map((material) => (
                <button className="material-row" key={material.id} onClick={() => setSelectedId(material.id)}>
                  <span className="file-icon">{material.extension?.toLowerCase() === "docx" ? <FileText size={20} /> : <File size={20} />}</span>
                  <span className="material-row__main">
                    <strong>{material.name}</strong>
                    <small><span>{material.extension?.toUpperCase() || "文件"}</span><span>{formatBytes(material.sizeBytes)}</span>{material.sharedBy?.name && <span><UserRound size={12} />{material.sharedBy.name}</span>}</small>
                  </span>
                  <span className="material-row__date">{formatDate(material.sharedAt)}</span>
                  <Badge tone={material.learningState === "learned" ? "green" : "amber"}>{material.learningState === "learned" ? "已学习" : "待学习"}</Badge>
                  <ChevronRight size={17} />
                </button>
              ))}
            </div>
          ) : <EmptyState title="当前页没有匹配资料" description="可以切换状态、类型或清空筛选词。" />}
          <div className="pagination">
            <span>第 {materials.data.page} 页</span>
            <div>
              <Button variant="ghost" size="small" disabled={page <= 1} onClick={() => setPageNumber((value) => value - 1)}><ChevronLeft size={16} />上一页</Button>
              <Button variant="ghost" size="small" disabled={page * materials.data.pageSize >= materials.data.total} onClick={() => setPageNumber((value) => value + 1)}>下一页<ChevronRight size={16} /></Button>
            </div>
          </div>
        </Card>
      )}

      {selectedId && (
        <div className="drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedId(undefined); }}>
          <aside className="detail-drawer">
            <div className="detail-drawer__header">
              <div><span className="eyebrow">资料详情</span><h2>{details.data?.metadata.name ?? "正在读取…"}</h2></div>
              <button className="icon-button" onClick={() => setSelectedId(undefined)} aria-label="关闭"><X size={19} /></button>
            </div>
            {details.isLoading && <Loading />}
            {details.isError && <ErrorState error={details.error} retry={() => details.refetch()} />}
            {details.data && (
              <div className="detail-drawer__content">
                <div className="detail-summary">
                  <span className="file-icon file-icon--large"><FileText size={26} /></span>
                  <div><strong>{details.data.metadata.extension?.toUpperCase() || "文件"}</strong><small>{formatBytes(details.data.metadata.sizeBytes)} · {details.data.metadata.subject?.name}</small></div>
                </div>
                <dl className="metadata-list">
                  <div><dt>分享者</dt><dd>{details.data.metadata.sharedBy?.name ?? "—"}</dd></div>
                  <div><dt>分享时间</dt><dd>{formatDate(details.data.metadata.sharedAt)}</dd></div>
                  <div><dt>学习阶段</dt><dd>{details.data.metadata.learningPhase ?? "—"}</dd></div>
                  <div><dt>截止时间</dt><dd>{formatDate(details.data.metadata.taskEndsAt)}</dd></div>
                  <div><dt>MD5 校验</dt><dd className="mono">{details.data.remoteMd5 ?? details.data.metadata.md5 ?? "—"}</dd></div>
                </dl>
                <div className="info-note"><CheckCircle2 size={17} />下载完成后会核对大小与 MD5，避免得到不完整文件。</div>
                {download.data && <div className="success-note"><CheckCircle2 size={17} />已保存到 {download.data.path}</div>}
                {download.isError && <ErrorState error={download.error} />}
                <Button disabled={download.isPending} onClick={() => download.mutate(selectedId)}>{download.isPending ? <RefreshCw className="spin" size={16} /> : <Download size={16} />}下载并校验</Button>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
