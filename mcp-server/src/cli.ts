#!/usr/bin/env node
/**
 * ZHLX-AI-tester 阶段 2 业务级测试 MCP Server CLI 启动入口（Node 22+ 零外部依赖原生运行）
 *
 * 用法示例：
 *   1) 本地 WorkBuddy stdio 模式（默认，绝不向 stdout 打印非协议日志）：
 *      node mcp-server/src/cli.ts --transport stdio
 *   2) 内网共享 Streamable HTTP / SSE 模式：
 *      node mcp-server/src/cli.ts --transport http --host 127.0.0.1 --port 8787
 *   3) 导出单文件离线人审 HTML 依赖图谱：
 *      node mcp-server/src/cli.ts --export-graph-html reports/qa-graph-preview.html
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureNoProxyHosts } from '../../poc-framework/core/cdp-helper.ts';
import { createTestMcpServer } from './server.ts';
import { renderQaGraphHtml } from './qa-rag.ts';
import { loadDotEnvIfPresent } from './env-config.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKSPACE = path.resolve(HERE, '../..');

function parseArgValue(argv: string[], flag: string, fallback = ''): string {
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return fallback;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const workspaceRoot = path.resolve(parseArgValue(argv, '--workspace', process.env.MCP_WORKSPACE_ROOT || DEFAULT_WORKSPACE));
  const runtimeDirArg = parseArgValue(argv, '--runtime-dir', process.env.MCP_RUNTIME_DIR || '');
  const runtimeDir = runtimeDirArg ? path.resolve(runtimeDirArg) : undefined;
  const exportGraphPath = parseArgValue(argv, '--export-graph-html', '');

  // 自动加载 workspaceRoot/.env（兼容 Windows/Linux 直接运行 cli.ts，不覆盖已显式注入的环境变量）
  loadDotEnvIfPresent(workspaceRoot, process.env);

  // 先豁免本地环回与业务/网关域名，防内网沙箱代理劫持 CDP 或内网模型调用
  ensureNoProxyHosts([
    process.env.DEBUG_CDP,
    process.env.TEST_CDP_URL,
    process.env.APP_BASE_URL,
    process.env.API_BASE_URL,
    process.env.LLM_BASE_URL,
    process.env.RAG_EMBEDDING_URL,
    process.env.RAG_RERANK_URL,
  ]);

  const srv = createTestMcpServer({ workspaceRoot, runtimeDir });

  if (exportGraphPath) {
    const outAbs = path.resolve(workspaceRoot, exportGraphPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    const html = renderQaGraphHtml(srv.ragEngine.getGraphSnapshot());
    fs.writeFileSync(outAbs, html, 'utf8');
    console.error(`[zhlx-test-mcp] 已导出单文件人审图谱：${outAbs}`);
    return;
  }

  const transport = parseArgValue(argv, '--transport', process.env.MCP_TRANSPORT || 'stdio').toLowerCase();

  const onExit = () => {
    void srv.shutdown().finally(() => process.exit(0));
  };
  process.once('SIGINT', onExit);
  process.once('SIGTERM', onExit);

  if (transport === 'http') {
    const host = parseArgValue(argv, '--host', process.env.MCP_HOST || '127.0.0.1');
    const port = Number(parseArgValue(argv, '--port', process.env.MCP_PORT || '8787'));
    const started = await srv.startHttp({ host, port });
    console.error(`[zhlx-test-mcp] Streamable HTTP/SSE 服务已就绪：${started.url}`);
    console.error(`[zhlx-test-mcp] 极薄 5 面板 Web 调度壳：http://${host}:${started.port}/`);
    console.error(`[zhlx-test-mcp] 健康检查：http://${host}:${started.port}/health | 工具数：${srv.engine.listToolDefinitions().length}`);
    return;
  }

  // stdio 模式：stdout 严格留给 JSON-RPC 2.0，所有提示信息只打 stderr
  srv.attachStdio();
  console.error(`[zhlx-test-mcp] stdio MCP 服务已就绪（workspace=${workspaceRoot}, tools=${srv.engine.listToolDefinitions().length}）`);
}

main().catch((err) => {
  console.error(`[zhlx-test-mcp] 启动失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
