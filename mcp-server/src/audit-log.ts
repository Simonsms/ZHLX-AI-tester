/**
 * 脱敏 AI / MCP 工具调用审计日志（JSONL 追加落盘 + 内存近期窗口查询）
 *
 * 用于监控 35B 工具调用频次、长轮询命中、返回行数（防上下文越界）与归因模型调用延迟；
 * 所有字段写入前强制经过 sanitizeForAudit 脱敏，绝不落明文密码/Token/Cookie。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AuditLogEntry } from './types.ts';
import { sanitizeForAudit } from './guardrails.ts';

export interface AuditLoggerOptions {
  logFilePath?: string;
  maxMemoryEntries?: number;
}

export class AuditLogger {
  readonly logFilePath: string | null;
  private readonly maxMemoryEntries: number;
  private readonly entries: AuditLogEntry[] = [];

  constructor(options: AuditLoggerOptions = {}) {
    this.logFilePath = options.logFilePath ? path.resolve(options.logFilePath) : null;
    this.maxMemoryEntries = Math.max(10, options.maxMemoryEntries ?? 200);
    if (this.logFilePath) {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
    }
  }

  record(entry: AuditLogEntry): AuditLogEntry {
    const safeEntry: AuditLogEntry = {
      ...entry,
      argSummary: (sanitizeForAudit(entry.argSummary) as Record<string, unknown>) || {},
      meta: entry.meta ? ((sanitizeForAudit(entry.meta) as Record<string, unknown>) || {}) : undefined,
    };

    this.entries.push(safeEntry);
    if (this.entries.length > this.maxMemoryEntries) {
      this.entries.splice(0, this.entries.length - this.maxMemoryEntries);
    }

    if (this.logFilePath) {
      try {
        fs.appendFileSync(this.logFilePath, `${JSON.stringify(safeEntry)}\n`, 'utf8');
      } catch {
        // 审计落盘异常不得阻断主业务，仅保留内存缓冲
      }
    }
    return safeEntry;
  }

  recent(limit = 50): AuditLogEntry[] {
    const n = Math.max(1, Math.min(this.maxMemoryEntries, limit));
    return this.entries.slice(-n);
  }

  stats(): {
    totalCalls: number;
    errorCalls: number;
    avgDurationMs: number;
    maxResponseLines: number;
    byTool: Record<string, number>;
  } {
    const byTool: Record<string, number> = {};
    let errorCalls = 0;
    let totalDuration = 0;
    let maxResponseLines = 0;
    for (const e of this.entries) {
      byTool[e.toolName] = (byTool[e.toolName] || 0) + 1;
      if (!e.ok) errorCalls += 1;
      totalDuration += e.durationMs;
      if (e.responseLines > maxResponseLines) maxResponseLines = e.responseLines;
    }
    return {
      totalCalls: this.entries.length,
      errorCalls,
      avgDurationMs: this.entries.length > 0 ? Math.round(totalDuration / this.entries.length) : 0,
      maxResponseLines,
      byTool,
    };
  }
}
