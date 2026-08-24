import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { save } from "@tauri-apps/plugin-dialog";
import DOMPurify from "dompurify";
import {
  BookMarked,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileJson,
  Filter,
  RefreshCw,
  Search,
  Tags,
} from "lucide-react";
import { apiCall } from "../lib/api";
import type { CatalogItem, Question, QuestionPage, QuestionType, Subject, Textbook } from "../lib/types";
import { useAppStore } from "../store/app-store";
import { Badge, Button, Card, EmptyState, ErrorState, Loading, PageHeader, SessionRequired } from "../components/ui";

interface SubjectDetails {
  subject: Subject;
  types: QuestionType[];
  books: Textbook[];
  catalog: CatalogItem[];
}

interface RawPage extends Omit<QuestionPage, "items"> {
  items: Array<Record<string, unknown>>;
}

export function XinjiaoyuPage() {
  const sessionPath = useAppStore((state) => state.sessionPaths.xinjiaoyu);
  const setAppPage = useAppStore((state) => state.setPage);
  const [subjectId, setSubjectId] = useState("");
  const [textbookId, setTextbookId] = useState("");
  const [search, setSearch] = useState("");
  const [committedSearch, setCommittedSearch] = useState("");
  const [sortOrder, setSortOrder] = useState<"newest" | "oldest">("newest");
  const [page, setPage] = useState(1);
  const [raw, setRaw] = useState(false);

  const subjects = useQuery({
    queryKey: ["xinjiaoyu", "subjects", sessionPath],
    queryFn: () => apiCall<Subject[]>("xinjiaoyu", "subjects.list", { sessionPath }),
    enabled: Boolean(sessionPath),
    retry: false,
  });

  useEffect(() => {
    if (!subjectId && subjects.data?.[0]) setSubjectId(subjects.data[0].id);
  }, [subjectId, subjects.data]);

  const subjectDetails = useQuery({
    queryKey: ["xinjiaoyu", "subject", sessionPath, subjectId, textbookId],
    queryFn: () => apiCall<SubjectDetails>("xinjiaoyu", "subjects.details", {
      sessionPath,
      subjectId,
      ...(textbookId ? { textbookId } : {}),
    }),
    enabled: Boolean(sessionPath && subjectId),
    retry: false,
  });

  const questions = useQuery({
    queryKey: ["xinjiaoyu", "questions", sessionPath, subjectId, textbookId, committedSearch, sortOrder, page, raw],
    queryFn: () => apiCall<QuestionPage | RawPage>("xinjiaoyu", raw ? "questions.rawPage" : "questions.page", {
      sessionPath,
      subjectId,
      query: {
        page,
        pageSize: 20,
        sortOrder,
        ...(textbookId ? { textbookId } : {}),
        ...(committedSearch ? { search: committedSearch } : {}),
      },
    }),
    enabled: Boolean(sessionPath && subjectId),
    retry: false,
  });

  const exportQuestions = useMutation({
    mutationFn: async () => {
      const subject = subjects.data?.find((item) => item.id === subjectId);
      const outputPath = await save({
        title: "导出结构化题目",
        defaultPath: `${subject?.name ?? "题库"}-questions.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!outputPath) return undefined;
      return apiCall<{ outputPath: string; count: number }>("xinjiaoyu", "questions.export", {
        sessionPath,
        subjectId,
        limit: 200,
        outputPath,
        query: {
          sortOrder,
          ...(textbookId ? { textbookId } : {}),
          ...(committedSearch ? { search: committedSearch } : {}),
        },
      });
    },
  });

  if (!sessionPath) {
    return <div className="page"><PageHeader eyebrow="新教育" title="题库" description="用统一的学科、教材和关键词入口查找题目。" /><SessionRequired onConfigure={() => setAppPage("settings")} /></div>;
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="新教育"
        title="题库"
        description="浏览规范化题目，按需查看答案，并导出可复用的结构化数据。"
        actions={<Button disabled={exportQuestions.isPending || !subjectId} onClick={() => exportQuestions.mutate()}><Download size={16} />导出 200 题</Button>}
      />

      <Card className="question-toolbar">
        <div className="question-toolbar__top">
          <label className="select-control select-control--solid">
            <span>学科</span>
            <select value={subjectId} onChange={(event) => { setSubjectId(event.target.value); setTextbookId(""); setPage(1); }}>
              {subjects.data?.map((subject) => <option value={subject.id} key={subject.id}>{subject.name} · {subject.stage}</option>)}
            </select>
          </label>
          <label className="select-control select-control--solid">
            <BookMarked size={15} />
            <select value={textbookId} onChange={(event) => { setTextbookId(event.target.value); setPage(1); }}>
              <option value="">全部教材</option>
              {subjectDetails.data?.books.map((book) => <option value={book.id} key={book.id}>{book.name}{book.edition ? ` · ${book.edition}` : ""}</option>)}
            </select>
          </label>
          <form className="search-control search-control--large" onSubmit={(event) => { event.preventDefault(); setCommittedSearch(search.trim()); setPage(1); }}>
            <Search size={17} />
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="输入题干关键词，按 Enter 搜索" />
          </form>
          <Button variant="secondary" onClick={() => questions.refetch()}><RefreshCw size={16} /></Button>
        </div>
        <div className="question-toolbar__bottom">
          <div className="inline-meta">
            <span><Tags size={14} />{countQuestionTypes(subjectDetails.data?.types ?? [])} 个题型</span>
            <span><BookMarked size={14} />{subjectDetails.data?.books.length ?? 0} 册教材</span>
            {textbookId && <span>{countCatalog(subjectDetails.data?.catalog ?? [])} 个目录节点</span>}
          </div>
          <div className="inline-controls">
            <label><Filter size={14} /><select value={sortOrder} onChange={(event) => { setSortOrder(event.target.value as "newest" | "oldest"); setPage(1); }}><option value="newest">最新优先</option><option value="oldest">最早优先</option></select></label>
            <label className="switch-control"><input type="checkbox" checked={raw} onChange={(event) => { setRaw(event.target.checked); setPage(1); }} /><span />原始数据</label>
          </div>
        </div>
      </Card>

      {subjects.isError && <ErrorState error={subjects.error} retry={() => subjects.refetch()} />}
      {questions.isLoading && <Loading label="正在检索题库…" />}
      {questions.isError && <ErrorState error={questions.error} retry={() => questions.refetch()} />}
      {exportQuestions.data && <div className="success-note">已导出 {exportQuestions.data.count} 道题到 {exportQuestions.data.outputPath}</div>}
      {exportQuestions.isError && <ErrorState error={exportQuestions.error} />}

      {questions.data && (
        <>
          <div className="results-heading">
            <div><strong>{subjects.data?.find((item) => item.id === subjectId)?.name ?? "题目"}</strong><span>匹配 {questions.data.total.toLocaleString()} 题，可访问 {questions.data.accessibleTotal.toLocaleString()} 题</span></div>
            <Badge tone={raw ? "amber" : "blue"}>{raw ? "RAW" : "规范化视图"}</Badge>
          </div>
          {questions.data.items.length ? (
            <div className="question-list">
              {raw
                ? (questions.data.items as Array<Record<string, unknown>>).map((question, index) => <RawQuestionCard question={question} index={(page - 1) * questions.data!.pageSize + index + 1} key={String(question.id ?? index)} />)
                : (questions.data.items as Question[]).map((question, index) => <QuestionCard question={question} index={(page - 1) * questions.data!.pageSize + index + 1} key={question.id} />)}
            </div>
          ) : <Card><EmptyState title="没有找到匹配题目" description="试试更短的关键词，或切换教材范围。" /></Card>}
          <div className="pagination pagination--standalone">
            <span>第 {questions.data.page} / {Math.max(questions.data.pageCount, 1)} 页</span>
            <div>
              <Button variant="secondary" size="small" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}><ChevronLeft size={16} />上一页</Button>
              <Button variant="secondary" size="small" disabled={page >= questions.data.pageCount} onClick={() => setPage((value) => value + 1)}>下一页<ChevronRight size={16} /></Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function QuestionCard({ question, index }: { question: Question; index: number }) {
  return (
    <Card className="question-card">
      <div className="question-card__header">
        <span className="question-number">{index}</span>
        <div className="question-tags">
          <Badge tone="blue">{question.questionType.subtype?.name ?? question.questionType.name}</Badge>
          <Badge>{question.difficulty.name}</Badge>
          {question.isSubjective && <Badge tone="amber">主观题</Badge>}
        </div>
        <span className="question-id">#{question.id}</span>
      </div>
      <QuestionContent question={question} number={String(index)} />
      {(question.tags.length > 0 || question.sources.length > 0) && <div className="question-card__meta">{question.tags.slice(0, 4).map((tag) => <span key={`${tag.category}-${tag.id}`}>#{tag.name}</span>)}{question.sources[0]?.name && <span>来源：{question.sources[0].name}</span>}</div>}
    </Card>
  );
}

function QuestionContent({ question, number, nested = false }: { question: Question; number: string; nested?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const detailLabels = [
    question.answerHtml && "答案",
    question.analysisHtml && "解析",
    question.translationHtml && "参考译文",
  ].filter(Boolean).join("、");
  return (
    <section className={nested ? "subquestion" : "question-content"}>
      {nested && (
        <div className="subquestion__header">
          <span className="subquestion__number">{number}</span>
          <Badge tone="blue">{question.questionType.subtype?.name ?? question.questionType.name}</Badge>
          {question.isSubjective && <Badge tone="amber">主观题</Badge>}
          <span className="question-id">#{question.id}</span>
        </div>
      )}
      <div className="rich-text question-stem" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(question.stemHtml) }} />
      {question.listeningTextHtml && (
        <div className="question-reference">
          <span>听力原文</span>
          <div className="rich-text" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(question.listeningTextHtml) }} />
        </div>
      )}
      {question.optionsHtml.length > 0 && (
        <div className="option-list">
          {question.optionsHtml.map((option, optionIndex) => <div key={optionIndex}><span>{String.fromCharCode(65 + optionIndex)}</span><div className="rich-text" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(option) }} /></div>)}
        </div>
      )}
      {question.children.length > 0 && (
        <div className="subquestion-list">
          <div className="subquestion-list__heading">共 {question.children.length} 小题</div>
          {question.children.map((child, childIndex) => (
            <QuestionContent
              question={child}
              number={`${number}.${childIndex + 1}`}
              nested
              key={child.id}
            />
          ))}
        </div>
      )}
      {detailLabels && <button className="answer-toggle" onClick={() => setExpanded((value) => !value)}><Eye size={15} />{expanded ? `收起${detailLabels}` : `查看${detailLabels}`}<ChevronDown size={15} className={expanded ? "rotate" : ""} /></button>}
      {detailLabels && expanded && (
        <div className="answer-panel">
          {question.answerHtml && <div><span>答案</span><div className="rich-text" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(question.answerHtml) }} /></div>}
          {question.analysisHtml && <div><span>解析</span><div className="rich-text" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(question.analysisHtml) }} /></div>}
          {question.translationHtml && <div><span>参考译文</span><div className="rich-text" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(question.translationHtml) }} /></div>}
        </div>
      )}
    </section>
  );
}

function RawQuestionCard({ question, index }: { question: Record<string, unknown>; index: number }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Card className="question-card raw-card">
      <button className="raw-card__heading" onClick={() => setExpanded((value) => !value)}>
        <span className="question-number">{index}</span>
        <FileJson size={18} />
        <strong>{String(question.typeName ?? "原始题目")}</strong>
        <span>#{String(question.id ?? "unknown")}</span>
        <ChevronDown size={16} className={expanded ? "rotate" : ""} />
      </button>
      {expanded && <pre>{JSON.stringify(question, null, 2)}</pre>}
    </Card>
  );
}

function countQuestionTypes(types: QuestionType[]): number {
  return types.reduce((total, item) => total + 1 + countQuestionTypes(item.children), 0);
}

function countCatalog(items: CatalogItem[]): number {
  return items.reduce((total, item) => total + 1 + countCatalog(item.children), 0);
}
