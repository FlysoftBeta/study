import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  BookOpenText,
  CheckCircle2,
  CircleDashed,
  FileStack,
  GraduationCap,
  LibraryBig,
  ShieldCheck,
} from "lucide-react";
import { apiCall } from "../lib/api";
import { useSessionStatus } from "../hooks/use-session-status";
import type { HomeworkPage, QuestionPage, StudySubject } from "../lib/types";
import { useAppStore, type AppPage, type SessionKey } from "../store/app-store";
import { Badge, Button, Card, PageHeader } from "../components/ui";

const services: Array<{
  key: SessionKey;
  page: AppPage;
  title: string;
  subtitle: string;
  icon: typeof FileStack;
  accent: string;
}> = [
  { key: "changyan", page: "changyan", title: "畅言班级资料", subtitle: "课件、文档与学习任务", icon: FileStack, accent: "coral" },
  { key: "zhixue", page: "zhixue", title: "智学作业", subtitle: "作业、报告与附件", icon: GraduationCap, accent: "blue" },
  { key: "xinjiaoyu", page: "xinjiaoyu", title: "新教育题库", subtitle: "题目检索与结构化导出", icon: LibraryBig, accent: "green" },
];

export function HomePage() {
  const setPage = useAppStore((state) => state.setPage);
  const paths = useAppStore((state) => state.sessionPaths);
  const changyan = useSessionStatus("changyan");
  const zhixue = useSessionStatus("zhixue");
  const xinjiaoyu = useSessionStatus("xinjiaoyu");
  const statuses = { changyan, zhixue, xinjiaoyu };
  const connected = Object.values(statuses).filter((query) => query.isSuccess).length;

  const subjectCount = useQuery({
    queryKey: ["home", "changyan", "subjects", paths.changyan],
    queryFn: () => apiCall<StudySubject[]>("changyan", "subjects.list", { sessionPath: paths.changyan }),
    enabled: changyan.isSuccess,
    staleTime: 120_000,
  });
  const activeHomework = useQuery({
    queryKey: ["home", "zhixue", "active", paths.zhixue],
    queryFn: () => apiCall<HomeworkPage>("zhixue", "homeworks.page", {
      sessionPath: paths.zhixue,
      query: { bucket: "active", page: 1, pageSize: 5 },
    }),
    enabled: zhixue.isSuccess,
    staleTime: 120_000,
  });
  const recentQuestions = useQuery({
    queryKey: ["home", "xinjiaoyu", "preview", paths.xinjiaoyu],
    queryFn: async () => {
      const subjects = await apiCall<Array<{ id: string }>>("xinjiaoyu", "subjects.list", { sessionPath: paths.xinjiaoyu });
      if (!subjects[0]) return undefined;
      return apiCall<QuestionPage>("xinjiaoyu", "questions.page", {
        sessionPath: paths.xinjiaoyu,
        subjectId: subjects[0].id,
        query: { page: 1, pageSize: 1 },
      });
    },
    enabled: xinjiaoyu.isSuccess,
    staleTime: 120_000,
  });

  return (
    <div className="page page--home">
      <PageHeader
        eyebrow="学习工作台"
        title="今天想从哪里开始？"
        description="把分散的资料、作业和题库收进一个安静、清晰的桌面空间。"
        actions={<Button variant="secondary" onClick={() => setPage("settings")}><ShieldCheck size={16} />账号设置</Button>}
      />

      <Card className="hero-card">
        <div className="hero-card__copy">
          <Badge tone={connected === 3 ? "green" : "blue"}>{connected} / 3 个服务已连接</Badge>
          <h2>资料不再散落，学习进度一目了然。</h2>
          <p>所有 API 操作都在本机执行。StudyHub 只组织数据，不改变上游服务中的学习状态。</p>
        </div>
        <div className="hero-card__mark"><BookOpenText size={50} strokeWidth={1.4} /></div>
      </Card>

      <div className="metric-grid">
        <Card className="metric-card">
          <span className="metric-card__label">畅言学科</span>
          <strong>{subjectCount.data?.length ?? "—"}</strong>
          <span>{subjectCount.data?.filter((item) => item.hasPendingMaterials).length ?? 0} 个有待学资料</span>
        </Card>
        <Card className="metric-card">
          <span className="metric-card__label">进行中作业</span>
          <strong>{activeHomework.data?.totalItems ?? "—"}</strong>
          <span>显示需要优先处理的任务</span>
        </Card>
        <Card className="metric-card">
          <span className="metric-card__label">题库可访问</span>
          <strong>{recentQuestions.data?.accessibleTotal ?? "—"}</strong>
          <span>当前默认学科的题目上限</span>
        </Card>
      </div>

      <div className="section-heading">
        <div><span className="eyebrow">服务</span><h2>三个空间，一个入口</h2></div>
      </div>
      <div className="service-grid">
        {services.map(({ key, page, title, subtitle, icon: Icon, accent }) => {
          const query = statuses[key];
          const configured = Boolean(paths[key]);
          const available = query.isSuccess;
          return (
            <button className="service-card" key={key} onClick={() => setPage(configured ? page : "settings")}>
              <span className={`service-card__icon service-card__icon--${accent}`}><Icon size={24} /></span>
              <span className="service-card__body">
                <strong>{title}</strong>
                <small>{subtitle}</small>
                <span className="service-card__status">
                  {available ? <><CheckCircle2 size={14} />已就绪</> : <><CircleDashed size={14} />{configured ? "需要检查" : "尚未连接"}</>}
                </span>
              </span>
              <ArrowRight size={18} className="service-card__arrow" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
