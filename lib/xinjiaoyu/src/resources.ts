import type { APIClient } from "./client.js";
import { XinjiaoyuError } from "./errors.js";
import { normalizeQuestion } from "./normalize.js";
import type {
  CatalogItem,
  Page,
  Question,
  QuestionQuery,
  QuestionType,
  RawQuestion,
  Subject,
  Textbook,
} from "./types.js";

interface AuditGroup {
  courseId: string;
  course: string;
  phaseId: string;
  phase: string;
}

interface AuditConfig {
  unints?: Array<{ auditGroups?: AuditGroup[] }>;
}

interface SubjectRecord {
  info: Subject;
  courseId: string;
  stageId: string;
}

interface RawQuestionType {
  id: string;
  name: string;
  isSubjective: boolean;
  children?: RawQuestionType[] | null;
}

interface QuestionTypeGroup {
  questionsTypeList?: RawQuestionType[];
}

interface RawTextbookType {
  key: string;
}

interface RawTextbook {
  id: string;
  textBookName: string;
  typeName?: string;
  gradeName?: string;
  semesterName?: string;
}

interface RawCatalogItem {
  key: string;
  value: string;
  labelId?: string | null;
  dimensionId?: string | null;
  labelStatus?: number | null;
  children?: RawCatalogItem[] | null;
}

interface DimensionTag {
  dimensionId: string;
  tagId: string;
}

interface RawPage<T> {
  current: string | number;
  size: string | number;
  pages: string | number;
  total: string | number;
  realTotal: string | number;
  records: T[];
}

interface QueryContext {
  textbookId: string;
  dimensionTags: DimensionTag[];
}

function asList<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const record = value as { records?: unknown; rows?: unknown };
    if (Array.isArray(record.records)) return record.records as T[];
    if (Array.isArray(record.rows)) return record.rows as T[];
  }
  return [];
}

function publicQuestionType(raw: RawQuestionType): QuestionType {
  return {
    id: raw.id,
    name: raw.name,
    isSubjective: Boolean(raw.isSubjective),
    children: (raw.children ?? []).map(publicQuestionType),
  };
}

function publicCatalogItem(raw: RawCatalogItem): CatalogItem {
  return {
    id: raw.key,
    title: raw.value,
    children: (raw.children ?? []).map(publicCatalogItem),
  };
}

async function rawCatalog(client: APIClient, textbookId: string): Promise<RawCatalogItem[]> {
  return client.post<RawCatalogItem[]>("/api/v3/server_base/catalogNew/list", {
    textBookId: textbookId,
    includeHidden: true,
  });
}

function flattenCatalog(nodes: RawCatalogItem[]): RawCatalogItem[] {
  const result: RawCatalogItem[] = [];
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    result.push(node);
    stack.push(...(node.children ?? []));
  }
  return result;
}

export class SubjectsResource implements AsyncIterable<SubjectResource> {
  private recordsPromise: Promise<SubjectRecord[]> | undefined;
  private readonly instances = new Map<string, SubjectResource>();

  constructor(private readonly client: APIClient) {}

  get all(): Promise<Subject[]> {
    return this.records().then((records) => records.map(({ info }) => info));
  }

  async byId(id: string): Promise<SubjectResource> {
    const record = (await this.records()).find(({ info }) => info.id === id);
    if (!record) throw new XinjiaoyuError(`找不到学科 id=${id}`);
    return this.resource(record);
  }

  async byName(name: string): Promise<SubjectResource> {
    const record = (await this.records()).find(({ info }) => info.name === name);
    if (!record) throw new XinjiaoyuError(`找不到学科“${name}”`);
    return this.resource(record);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SubjectResource> {
    for (const record of await this.records()) yield this.resource(record);
  }

  private resource(record: SubjectRecord): SubjectResource {
    let instance = this.instances.get(record.info.id);
    if (!instance) {
      instance = new SubjectResource(this.client, record);
      this.instances.set(record.info.id, instance);
    }
    return instance;
  }

  private records(): Promise<SubjectRecord[]> {
    this.recordsPromise ??= this.load();
    return this.recordsPromise;
  }

  private async load(): Promise<SubjectRecord[]> {
    const config = await this.client.get<AuditConfig>("/api/v3/server_system/audit/cfg/query");
    const unique = new Map<string, SubjectRecord>();
    for (const unit of config.unints ?? []) {
      for (const group of unit.auditGroups ?? []) {
        if (group.phaseId === this.client.stageId && !unique.has(group.courseId)) {
          unique.set(group.courseId, {
            info: { id: group.courseId, name: group.course, stage: group.phase },
            courseId: group.courseId,
            stageId: group.phaseId,
          });
        }
      }
    }
    return [...unique.values()].sort(
      (left, right) => Number(left.info.id) - Number(right.info.id),
    );
  }
}

export class SubjectResource {
  readonly info: Subject;
  private questionsResource: SubjectQuestionsResource | undefined;
  private typesPromise: Promise<QuestionType[]> | undefined;
  private booksPromise: Promise<Textbook[]> | undefined;

  constructor(
    private readonly client: APIClient,
    private readonly record: SubjectRecord,
  ) {
    this.info = record.info;
  }

  get questions(): SubjectQuestionsResource {
    this.questionsResource ??= new SubjectQuestionsResource(
      this.client,
      this,
      this.record.courseId,
      this.record.stageId,
    );
    return this.questionsResource;
  }

  get types(): Promise<QuestionType[]> {
    this.typesPromise ??= this.loadTypes();
    return this.typesPromise;
  }

  get books(): Promise<Textbook[]> {
    this.booksPromise ??= this.loadBooks();
    return this.booksPromise;
  }

  async catalog(textbookId?: string): Promise<CatalogItem[]> {
    const selectedId = textbookId ?? (await this.books)[0]?.id;
    if (!selectedId) throw new XinjiaoyuError(`学科“${this.info.name}”没有可用教材`);
    return (await rawCatalog(this.client, selectedId)).map(publicCatalogItem);
  }

  private async loadTypes(): Promise<QuestionType[]> {
    const groups = await this.client.post<QuestionTypeGroup[]>(
      "/api/v3/server_questions/questions/type/management/list/byScene",
      { courseId: this.record.courseId, phaseId: this.record.stageId, sceneType: 1 },
    );
    return (groups[0]?.questionsTypeList ?? []).map(publicQuestionType);
  }

  private async loadBooks(): Promise<Textbook[]> {
    const types = await this.client.post<unknown>("/api/v3/server_base/textbook/type/list", {
      phaseId: this.record.stageId,
      courseId: this.record.courseId,
      questionFilter: 1,
    });
    const firstType = asList<RawTextbookType>(types)[0];
    if (!firstType) return [];
    const books = await this.client.post<unknown>("/api/v3/server_base/textbook/list", {
      phaseId: this.record.stageId,
      courseId: this.record.courseId,
      textBookTypeId: firstType.key,
      questionFilter: 1,
    });
    return asList<RawTextbook>(books).map((book) => ({
      id: book.id,
      name: book.textBookName,
      ...(book.typeName ? { edition: book.typeName } : {}),
      ...(book.gradeName ? { grade: book.gradeName } : {}),
      ...(book.semesterName ? { semester: book.semesterName } : {}),
    }));
  }
}

export class SubjectQuestionsResource implements AsyncIterable<Question> {
  private contextPromise: Promise<QueryContext> | undefined;

  constructor(
    private readonly client: APIClient,
    private readonly subject: SubjectResource,
    private readonly courseId: string,
    private readonly stageId: string,
  ) {}

  async page(query: QuestionQuery = {}): Promise<Page<Question>> {
    const raw = await this.rawPage(query);
    return { ...raw, items: raw.items.map(normalizeQuestion) };
  }

  async rawPage(query: QuestionQuery = {}): Promise<Page<RawQuestion>> {
    const context = await this.context(query.textbookId);
    const requestedPageSize = Math.max(10, query.pageSize ?? 20);
    const body = {
      size: requestedPageSize,
      current: query.page ?? 1,
      status: 0,
      logicTypeIds: null,
      phaseId: this.stageId,
      courseId: this.courseId,
      isDesc: query.sortOrder !== "oldest",
      sortMode: 1,
      tagIdsType: 0,
      textBookId: context.textbookId,
      classicType: null,
      ruleType: null,
      search: query.search ?? "",
      isAllBook: true,
      dimensionTagList: context.dimensionTags,
      userId: this.client.userId,
      filterOutUserSchoolId: this.client.schoolId,
      scope: 1,
      ...(query.difficultyIds ? { difficultyIds: query.difficultyIds } : {}),
    };
    const raw = await this.client.post<RawPage<RawQuestion>>(
      "/api/v3/server_questions/questions/bank/query/list/all/esDetail",
      body,
    );
    const accessibleTotal = Number(raw.total) || 0;
    return {
      page: Number(raw.current) || query.page || 1,
      pageSize: Number(raw.size) || requestedPageSize,
      pageCount: Number(raw.pages) || 0,
      total: Number(raw.realTotal) || accessibleTotal,
      accessibleTotal,
      items: raw.records ?? [],
    };
  }

  async *pages(query: Omit<QuestionQuery, "page"> = {}): AsyncGenerator<Page<Question>> {
    for await (const page of this.rawPages(query)) {
      yield { ...page, items: page.items.map(normalizeQuestion) };
    }
  }

  async *rawPages(query: Omit<QuestionQuery, "page"> = {}): AsyncGenerator<Page<RawQuestion>> {
    let pageNumber = 1;
    while (true) {
      const page = await this.rawPage({ ...query, page: pageNumber });
      yield page;
      if (page.items.length === 0 || pageNumber >= page.pageCount) return;
      pageNumber += 1;
    }
  }

  async *take(limit: number, query: Omit<QuestionQuery, "page"> = {}): AsyncGenerator<Question> {
    for await (const raw of this.takeRaw(limit, query)) yield normalizeQuestion(raw);
  }

  async *takeRaw(
    limit: number,
    query: Omit<QuestionQuery, "page"> = {},
  ): AsyncGenerator<RawQuestion> {
    if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit 必须是非负整数");
    let count = 0;
    for await (const page of this.rawPages(query)) {
      for (const question of page.items) {
        if (count >= limit) return;
        yield question;
        count += 1;
      }
      if (count >= limit) return;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Question> {
    return this.take(Number.MAX_SAFE_INTEGER);
  }

  private context(textbookId?: string): Promise<QueryContext> {
    if (textbookId) return this.loadContext(textbookId);
    this.contextPromise ??= this.loadContext();
    return this.contextPromise;
  }

  private async loadContext(textbookId?: string): Promise<QueryContext> {
    const selectedId = textbookId ?? (await this.subject.books)[0]?.id;
    if (!selectedId) throw new XinjiaoyuError(`学科“${this.subject.info.name}”没有可用教材`);
    const catalog = await rawCatalog(this.client, selectedId);
    const seen = new Set<string>();
    const dimensionTags: DimensionTag[] = [];
    for (const node of flattenCatalog(catalog)) {
      if (
        node.labelStatus !== 2
        && node.dimensionId
        && node.labelId
        && !seen.has(`${node.dimensionId}:${node.labelId}`)
      ) {
        seen.add(`${node.dimensionId}:${node.labelId}`);
        dimensionTags.push({ dimensionId: node.dimensionId, tagId: node.labelId });
      }
    }
    return { textbookId: selectedId, dimensionTags };
  }
}
