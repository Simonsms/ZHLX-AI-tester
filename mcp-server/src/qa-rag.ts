/**
 * Hybrid QA-RAG 联合检索引擎（search_qa_knowledge 工具核心 · ADR-09 / ADR-10）
 *
 * 两层协同：
 *   1. 结构化图谱层（qa-graph/*.json）：按 5 类节点（MicroPage/BusinessAPI/DataEntity/AuthRole/PitfallRule）
 *      做 1~2 跳确定性邻居展开，精准还原 PO 签名、关联接口、造数实体与排坑规则编号；
 *   2. 语义/分块文档层（docs/microapp-pitfalls-playbook.md、causes.md、architecture.md 等）：
 *      按标题语义切块，纯离线默认走零依赖中英文 BM25，配置内网 new-api（qwen3-embedding-4b / bge-reranker-v2-m3）后
 *      自动升级为向量相似度 + Rerank 重排，端点异常时平滑降级不中断服务；
 *   3. 35B 上下文护栏：单次总返回硬控 <=80 行（默认 80，上限 80），top_k <= 5。
 */
import fs from 'node:fs';
import path from 'node:path';
import { esc } from '../../reusable-kit/src/utils.mjs';
import type {
  QaGraphDocument,
  QaGraphEdge,
  QaGraphNode,
  QaKnowledgeCategory,
  QaKnowledgeChunk,
  SearchQaKnowledgeResult,
} from './types.ts';
import { clampLines } from './guardrails.ts';

export interface QaRagOptions {
  workspaceRoot: string;
  graphDir?: string;
  extraDocFiles?: string[];
  envObj?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

export interface SearchQaInput {
  query: string;
  category?: QaKnowledgeCategory;
  topK?: number;
  maxLines?: number;
}

interface InternalDocChunk {
  id: string;
  category: Exclude<QaKnowledgeCategory, 'all'>;
  sourceFile: string;
  title: string;
  content: string;
  tokens: string[];
}

/** 中英文混合轻量分词：英文单词/标识符/P编号 + 中文二元切词（零第三方分词依赖） */
export function tokenizeText(text: string): string[] {
  const s = String(text || '').toLowerCase();
  const tokens: string[] = [];

  // 英文词元、API 片段、规则编号（如 p18, c2.1, hybrid-api）
  const ascii = s.match(/[a-z0-9_./-]{2,}/g) || [];
  for (const w of ascii) {
    tokens.push(w);
    if (w.includes('-') || w.includes('_') || w.includes('/')) {
      for (const part of w.split(/[-_/]+/)) {
        if (part.length >= 2) tokens.push(part);
      }
    }
  }

  // 中文连续段切 2-gram 与单字（覆盖短词如“下拉”“假绿”“鉴权”“分页”）
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.push(run.slice(i, i + 2));
    }
    if (run.length <= 4) tokens.push(run);
  }
  return tokens;
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function inferCategoryFromSource(sourceFile: string, heading: string): Exclude<QaKnowledgeCategory, 'all'> {
  const combined = `${sourceFile} ${heading}`.toLowerCase();
  if (/locator|select|element-plus|下拉|定位|锚定|分页|遮罩/.test(combined)) return 'locator';
  if (/pitfall|playbook|排坑|p\d+|cause|性能/.test(combined)) return 'pitfall';
  if (/bug|缺陷|假绿|no_api|suspect_bug|归因/.test(combined)) return 'bug';
  if (/graph/.test(combined)) return 'graph';
  return 'contract';
}

function splitMarkdownIntoChunks(
  absPath: string,
  workspaceRoot: string,
): InternalDocChunk[] {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return [];
  const rel = path.relative(workspaceRoot, absPath).replace(/\\/g, '/');
  const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);

  const sections: Array<{ title: string; body: string[] }> = [];
  let current = { title: path.basename(absPath), body: [] as string[] };

  for (const line of lines) {
    const h = line.match(/^#{1,3}\s+(.+)$/);
    if (h) {
      if (current.body.some((l) => l.trim())) sections.push(current);
      current = { title: h[1].trim(), body: [line] };
    } else {
      current.body.push(line);
    }
  }
  if (current.body.some((l) => l.trim())) sections.push(current);

  const out: InternalDocChunk[] = [];
  sections.forEach((sec, idx) => {
    const compact = sec.body.join('\n').trim();
    if (compact.length < 15) return;
    // 单块过长时裁为 ~24 行片段，避免单块吃光 80 行预算
    const trimmed = clampLines(compact, 24).text;
    out.push({
      id: `doc:${rel}#${idx + 1}`,
      category: inferCategoryFromSource(rel, sec.title),
      sourceFile: rel,
      title: sec.title,
      content: trimmed,
      tokens: tokenizeText(`${sec.title}\n${trimmed}`),
    });
  });
  return out;
}

export class HybridQaRagEngine {
  readonly workspaceRoot: string;
  readonly graphDir: string;
  private readonly envObj: Record<string, string | undefined>;
  private readonly fetchFn: typeof fetch;
  private readonly nodes = new Map<string, QaGraphNode>();
  private readonly edges: QaGraphEdge[] = [];
  private readonly docChunks: InternalDocChunk[] = [];
  private readonly embeddingCache = new Map<string, number[]>();

  constructor(options: QaRagOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.graphDir = path.resolve(options.graphDir ?? path.join(this.workspaceRoot, 'qa-graph'));
    this.envObj = options.envObj ?? process.env;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
    this.reload(options.extraDocFiles);
  }

  /** 重新扫描图谱与仓库权威知识文档 */
  reload(extraDocFiles: string[] = []): void {
    this.nodes.clear();
    this.edges.length = 0;
    this.docChunks.length = 0;

    // 1) 加载 qa-graph/*.json（跳过 schema.json）
    if (fs.existsSync(this.graphDir) && fs.statSync(this.graphDir).isDirectory()) {
      const files = fs
        .readdirSync(this.graphDir)
        .filter((f) => f.endsWith('.json') && f !== 'schema.json')
        .sort();
      for (const file of files) {
        try {
          const doc = JSON.parse(fs.readFileSync(path.join(this.graphDir, file), 'utf8')) as QaGraphDocument;
          for (const n of doc.nodes || []) {
            if (n && n.id) this.nodes.set(n.id, n);
          }
          for (const e of doc.edges || []) {
            if (e && e.from && e.to) this.edges.push(e);
          }
        } catch {
          // 跳过格式异常图谱文件
        }
      }
    }

    // 2) 加载内置权威文档切片（不引入无关大目录）
    const defaultDocs = [
      'docs/microapp-pitfalls-playbook.md',
      'docs/drissionpage-poc-guide.md',
      'docs/architecture.md',
      'workbuddy/skills/web-e2e-perf-diagnose/causes.md',
      'workbuddy/skills/web-e2e-heal-triage/SKILL.md',
      ...extraDocFiles,
    ];
    for (const rel of defaultDocs) {
      const abs = path.isAbsolute(rel) ? rel : path.join(this.workspaceRoot, rel);
      this.docChunks.push(...splitMarkdownIntoChunks(abs, this.workspaceRoot));
    }

    // 3) 支持 qa-graph/docs/*.md 扩展历史缺陷/业务契约文档
    const customDocsDir = path.join(this.graphDir, 'docs');
    if (fs.existsSync(customDocsDir) && fs.statSync(customDocsDir).isDirectory()) {
      for (const f of fs.readdirSync(customDocsDir).filter((x) => x.endsWith('.md'))) {
        this.docChunks.push(...splitMarkdownIntoChunks(path.join(customDocsDir, f), this.workspaceRoot));
      }
    }
  }

  getGraphSnapshot(): QaGraphDocument {
    return {
      version: '1.0.0',
      updatedAt: new Date().toISOString().slice(0, 10),
      nodes: [...this.nodes.values()],
      edges: [...this.edges],
    };
  }

  /** 执行 Hybrid QA-RAG 检索（图谱 1~2 跳 + BM25 / 内网 Embedding+Reranker，严格 <=80 行） */
  async search(input: SearchQaInput): Promise<SearchQaKnowledgeResult> {
    const query = String(input.query || '').trim();
    const category: QaKnowledgeCategory = input.category || 'all';
    const topK = Math.max(1, Math.min(5, Math.floor(input.topK ?? 4)));
    const maxLines = Math.max(20, Math.min(80, Math.floor(input.maxLines ?? 80)));
    const warnings: string[] = [];

    if (!query) {
      return {
        query: '',
        category,
        retrievalMode: 'graph+bm25-offline',
        totalMatched: 0,
        returnedChunks: 0,
        totalLines: 0,
        maxLines,
        truncated: false,
        graphNeighbors: [],
        chunks: [],
        warnings: ['query 不能为空'],
      };
    }

    const qTokens = tokenizeText(query);

    // Phase A: 图谱种子命中 + 1~2 跳邻居确定性展开
    const graphCandidates = this.searchGraphWithHops(query, qTokens, category);

    // Phase B: 文档分块 BM25 离线初排
    const filteredDocs =
      category === 'all'
        ? this.docChunks
        : this.docChunks.filter((c) => c.category === category);
    const bm25Docs = this.scoreDocsBm25(filteredDocs, qTokens).slice(0, 12);

    let retrievalMode: SearchQaKnowledgeResult['retrievalMode'] = 'graph+bm25-offline';

    // Phase C: 若配置内网 Embedding 端点（qwen3-embedding-4b / bge-large-zh-v1.5），叠加语义向量相似度
    const embedUrl = String(this.envObj.RAG_EMBEDDING_URL || '').trim();
    if (embedUrl && !embedUrl.includes('<internal') && bm25Docs.length > 0) {
      const vecScored = await this.rescoreWithEmbedding(query, bm25Docs, embedUrl);
      if (vecScored.ok) {
        retrievalMode = 'graph+vector';
      } else if (vecScored.warning) {
        warnings.push(vecScored.warning);
      }
    }

    // 合并图谱确定性块与文档候选
    const combined: QaKnowledgeChunk[] = [
      ...graphCandidates.chunks,
      ...bm25Docs.map((d) => ({
        id: d.chunk.id,
        category: d.chunk.category,
        sourceFile: d.chunk.sourceFile,
        title: d.chunk.title,
        score: Number(d.score.toFixed(3)),
        retrievalMethod: (retrievalMode === 'graph+vector' ? 'hybrid' : 'bm25') as QaKnowledgeChunk['retrievalMethod'],
        content: d.chunk.content,
      })),
    ];

    // Phase D: 若配置内网 Reranker（bge-reranker-v2-m3），执行二次语义重排
    const rerankUrl = String(this.envObj.RAG_RERANK_URL || '').trim();
    let ordered = combined.sort((a, b) => b.score - a.score);
    if (rerankUrl && !rerankUrl.includes('<internal') && ordered.length > 1) {
      const reranked = await this.rerankCandidates(query, ordered.slice(0, 10), rerankUrl);
      if (reranked.ok && reranked.items) {
        ordered = reranked.items;
        retrievalMode = 'graph+vector+rerank';
      } else if (reranked.warning) {
        warnings.push(reranked.warning);
      }
    }

    // 严格落实 topK 与 <=80 行上下文预算硬截断
    const selected: QaKnowledgeChunk[] = [];
    let usedLines = 0;
    let truncated = false;
    const picked = ordered.slice(0, topK);

    for (const item of picked) {
      const remaining = maxLines - usedLines;
      if (remaining <= 2) {
        truncated = true;
        break;
      }
      // 每个 chunk 头部占 1 行摘要，剩余给正文
      const bodyBudget = Math.max(1, remaining - 1);
      const bodyLines = item.content.split(/\r?\n/);
      if (bodyLines.length <= bodyBudget) {
        selected.push(item);
        usedLines += bodyLines.length + 1;
      } else {
        const clamped = clampLines(item.content, Math.max(1, bodyBudget - 1));
        selected.push({ ...item, content: clamped.text });
        usedLines += clamped.text.split(/\r?\n/).length + 1;
        truncated = true;
        break;
      }
    }

    return {
      query,
      category,
      retrievalMode,
      totalMatched: ordered.length,
      returnedChunks: selected.length,
      totalLines: usedLines,
      maxLines,
      truncated,
      graphNeighbors: graphCandidates.neighbors,
      chunks: selected,
      warnings,
    };
  }

  private searchGraphWithHops(
    query: string,
    qTokens: string[],
    category: QaKnowledgeCategory,
  ): { chunks: QaKnowledgeChunk[]; neighbors: string[] } {
    if (this.nodes.size === 0) return { chunks: [], neighbors: [] };
    const qLower = query.toLowerCase();

    const scoredSeeds: Array<{ node: QaGraphNode; score: number }> = [];
    for (const node of this.nodes.values()) {
      const hay = `${node.id} ${node.kind} ${node.name} ${node.module || ''} ${node.summary} ${node.sourceFile || ''} ${JSON.stringify(node.metadata || {})}`.toLowerCase();
      let score = 0;
      if (hay.includes(qLower) && qLower.length >= 2) score += 6;
      for (const tok of new Set(qTokens)) {
        if (hay.includes(tok)) score += tok.length >= 3 ? 2.2 : 1.1;
      }
      if (category === 'pitfall' && node.kind === 'PitfallRule') score *= 1.3;
      if (category === 'contract' && (node.kind === 'BusinessAPI' || node.kind === 'MicroPage')) score *= 1.3;
      if (score > 0) scoredSeeds.push({ node, score });
    }

    scoredSeeds.sort((a, b) => b.score - a.score);
    const seeds = scoredSeeds.slice(0, 2);
    if (seeds.length === 0) return { chunks: [], neighbors: [] };

    // 展开 1~2 跳邻居关系（双向遍历有向边，精确还原 PO ↔ API ↔ DataEntity ↔ Pitfall 链）
    const visitedIds = new Set<string>(seeds.map((s) => s.node.id));
    const relatedEdges: QaGraphEdge[] = [];
    let frontier = new Set<string>(visitedIds);

    for (let hop = 0; hop < 2; hop++) {
      const nextFrontier = new Set<string>();
      for (const edge of this.edges) {
        if (frontier.has(edge.from) || frontier.has(edge.to)) {
          if (!relatedEdges.includes(edge)) relatedEdges.push(edge);
          if (!visitedIds.has(edge.from)) {
            visitedIds.add(edge.from);
            nextFrontier.add(edge.from);
          }
          if (!visitedIds.has(edge.to)) {
            visitedIds.add(edge.to);
            nextFrontier.add(edge.to);
          }
        }
      }
      frontier = nextFrontier;
      if (frontier.size === 0) break;
    }

    const neighborDescriptions: string[] = [];
    const graphLines: string[] = [];
    for (const id of visitedIds) {
      const n = this.nodes.get(id);
      if (!n) continue;
      neighborDescriptions.push(`${n.kind}:${n.name}`);
      graphLines.push(
        `- [${n.kind}] ${n.name}${n.sourceFile ? ` (${n.sourceFile})` : ''}: ${n.summary}`,
      );
    }
    if (relatedEdges.length > 0) {
      graphLines.push('依赖链：');
      for (const e of relatedEdges.slice(0, 10)) {
        graphLines.push(`  ${e.from} --${e.relation}--> ${e.to}${e.note ? ` (${e.note})` : ''}`);
      }
    }

    const chunk: QaKnowledgeChunk = {
      id: `graph:${seeds.map((s) => s.node.id).join('+')}`,
      category: category === 'all' ? 'graph' : category,
      sourceFile: 'qa-graph/demo-graph.json',
      title: `图谱 2 跳依赖子图：${seeds.map((s) => s.node.name).join(' / ')}`,
      score: Number((seeds[0].score + 5).toFixed(3)),
      retrievalMethod: 'graph-hop',
      content: clampLines(graphLines.join('\n'), 22).text,
    };
    return { chunks: [chunk], neighbors: neighborDescriptions };
  }

  private scoreDocsBm25(
    docs: InternalDocChunk[],
    qTokens: string[],
  ): Array<{ chunk: InternalDocChunk; score: number }> {
    if (docs.length === 0 || qTokens.length === 0) return [];
    const uniqueQ = [...new Set(qTokens)];
    const avgLen =
      docs.reduce((acc, d) => acc + d.tokens.length, 0) / Math.max(1, docs.length);
    const df = new Map<string, number>();
    for (const term of uniqueQ) {
      let count = 0;
      for (const d of docs) {
        if (d.tokens.includes(term)) count += 1;
      }
      df.set(term, count);
    }

    const k1 = 1.5;
    const b = 0.75;
    const scored: Array<{ chunk: InternalDocChunk; score: number }> = [];

    for (const d of docs) {
      const tfMap = new Map<string, number>();
      for (const t of d.tokens) tfMap.set(t, (tfMap.get(t) || 0) + 1);
      let score = 0;
      for (const term of uniqueQ) {
        const tf = tfMap.get(term) || 0;
        if (tf === 0) continue;
        const n = df.get(term) || 0;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        const denom = tf + k1 * (1 - b + (b * d.tokens.length) / Math.max(1, avgLen));
        score += idf * ((tf * (k1 + 1)) / denom);
      }
      if (score > 0) scored.push({ chunk: d, score });
    }
    return scored.sort((a, b) => b.score - a.score);
  }

  private async rescoreWithEmbedding(
    query: string,
    candidates: Array<{ chunk: InternalDocChunk; score: number }>,
    embedUrl: string,
  ): Promise<{ ok: boolean; warning?: string }> {
    const model = String(this.envObj.RAG_EMBEDDING_MODEL || 'qwen3-embedding-4b').trim();
    const apiKey = String(this.envObj.RAG_API_KEY || this.envObj.LLM_API_KEY || '').trim();
    const uncachedTexts: Array<{ key: string; text: string }> = [{ key: `q:${query}`, text: query }];
    for (const c of candidates) {
      if (!this.embeddingCache.has(c.chunk.id)) {
        uncachedTexts.push({ key: c.chunk.id, text: `${c.chunk.title}\n${c.chunk.content}`.slice(0, 1200) });
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await this.fetchFn(embedUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey && !apiKey.startsWith('<') ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model, input: uncachedTexts.map((u) => u.text) }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        return { ok: false, warning: `内网 Embedding 端点返回 HTTP ${resp.status}，已自动回退本地 BM25` };
      }
      const json = (await resp.json()) as { data?: Array<{ embedding?: number[] }> };
      const vectors = json.data || [];
      if (vectors.length !== uncachedTexts.length || !Array.isArray(vectors[0]?.embedding)) {
        return { ok: false, warning: '内网 Embedding 响应结构不匹配，已自动回退本地 BM25' };
      }
      const queryVec = vectors[0].embedding as number[];
      for (let i = 1; i < uncachedTexts.length; i++) {
        const vec = vectors[i]?.embedding;
        if (Array.isArray(vec)) this.embeddingCache.set(uncachedTexts[i].key, vec);
      }

      for (const c of candidates) {
        const docVec = this.embeddingCache.get(c.chunk.id);
        if (docVec) {
          const sim = cosineSimilarity(queryVec, docVec);
          // 融合 BM25 与向量余弦相似度
          c.score = c.score * 0.4 + Math.max(0, sim) * 10 * 0.6;
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        warning: `内网 Embedding 调用异常（${err instanceof Error ? err.message : String(err)}），已自动回退本地 BM25`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async rerankCandidates(
    query: string,
    candidates: QaKnowledgeChunk[],
    rerankUrl: string,
  ): Promise<{ ok: boolean; items?: QaKnowledgeChunk[]; warning?: string }> {
    const model = String(this.envObj.RAG_RERANK_MODEL || 'bge-reranker-v2-m3').trim();
    const apiKey = String(this.envObj.RAG_API_KEY || this.envObj.LLM_API_KEY || '').trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await this.fetchFn(rerankUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey && !apiKey.startsWith('<') ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          query,
          documents: candidates.map((c) => `${c.title}\n${c.content}`.slice(0, 1200)),
          top_n: candidates.length,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        return { ok: false, warning: `内网 Reranker 返回 HTTP ${resp.status}，保持初排结果` };
      }
      const json = (await resp.json()) as {
        results?: Array<{ index: number; relevance_score?: number; score?: number }>;
      };
      if (!Array.isArray(json.results) || json.results.length === 0) {
        return { ok: false, warning: '内网 Reranker 未返回 results 数组，保持初排结果' };
      }
      const reordered: QaKnowledgeChunk[] = [];
      for (const r of json.results) {
        const orig = candidates[r.index];
        if (!orig) continue;
        reordered.push({
          ...orig,
          score: Number(((r.relevance_score ?? r.score ?? orig.score) * 10).toFixed(3)),
          retrievalMethod: orig.retrievalMethod === 'graph-hop' ? 'graph-hop' : 'vector+rerank',
        });
      }
      return { ok: true, items: reordered };
    } catch (err) {
      return {
        ok: false,
        warning: `内网 Reranker 调用异常（${err instanceof Error ? err.message : String(err)}），保持初排结果`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 生成零外部依赖单文件离线人审 HTML 知识图谱（严格 HTML 转义防 XSS） */
export function renderQaGraphHtml(graph: QaGraphDocument): string {
  const kindColors: Record<QaGraphNode['kind'], string> = {
    MicroPage: '#2563eb',
    BusinessAPI: '#0d9488',
    DataEntity: '#16a34a',
    AuthRole: '#d97706',
    PitfallRule: '#dc2626',
  };
  const nodeRows = graph.nodes
    .map(
      (n) => `<tr>
        <td><span class="badge" style="background:${kindColors[n.kind]}">${esc(n.kind)}</span></td>
        <td><code>${esc(n.id)}</code></td>
        <td><strong>${esc(n.name)}</strong></td>
        <td><code>${esc(n.sourceFile || '-')}</code></td>
        <td>${esc(n.summary)}</td>
      </tr>`,
    )
    .join('\n');

  const edgeRows = graph.edges
    .map(
      (e) => `<tr>
        <td><code>${esc(e.from)}</code></td>
        <td><span class="rel">${esc(e.relation)}</span></td>
        <td><code>${esc(e.to)}</code></td>
        <td>${esc(e.note || '')}</td>
      </tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>ZHLX-AI-tester UI-API 业务依赖图谱审阅视图</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; background: #f8fafc; color: #0f172a; }
  h1, h2 { margin-bottom: 12px; }
  .meta { color: #475569; margin-bottom: 20px; font-size: 14px; }
  table { width: 100%; border-collapse: collapse; background: #fff; margin-bottom: 28px; box-shadow: 0 1px 3px rgba(15,23,42,.08); }
  th, td { border: 1px solid #e2e8f0; padding: 8px 10px; text-align: left; font-size: 13px; vertical-align: top; }
  th { background: #f1f5f9; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; color: #fff; font-size: 12px; }
  .rel { display: inline-block; padding: 2px 6px; border-radius: 4px; background: #e0f2fe; color: #0369a1; font-weight: 600; font-size: 12px; }
  code { background: #f1f5f9; padding: 1px 4px; border-radius: 4px; }
</style>
</head>
<body>
  <h1>UI-API 业务依赖图谱（人工审阅单文件视图）</h1>
  <div class="meta">版本：${esc(graph.version)} ｜ 更新日期：${esc(graph.updatedAt)} ｜ 节点数：${graph.nodes.length} ｜ 关系数：${graph.edges.length}</div>
  <h2>1. 节点清单（5 类结构化实体）</h2>
  <table>
    <thead><tr><th>类型</th><th>ID</th><th>名称</th><th>源码/文档落点</th><th>摘要</th></tr></thead>
    <tbody>${nodeRows}</tbody>
  </table>
  <h2>2. 有向依赖链</h2>
  <table>
    <thead><tr><th>起点节点</th><th>关系</th><th>目标节点</th><th>说明</th></tr></thead>
    <tbody>${edgeRows}</tbody>
  </table>
</body>
</html>`;
}
