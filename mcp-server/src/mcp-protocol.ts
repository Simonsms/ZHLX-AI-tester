/**
 * 零外部依赖 MCP 协议内核（JSON-RPC 2.0）+ 双传输层（stdio 与 Streamable HTTP / SSE）
 *
 * 兼容规范：
 *   - MCP Protocol Version: 2025-03-26 / 2024-11-05
 *   - stdio: 自动兼容 NDJSON（换行分隔，WorkBuddy/Claude/Codex 通用）与 Content-Length 帧头，
 *            严格禁止向 stdout 写非协议日志（日志全走 stderr）
 *   - Streamable HTTP:
 *       POST /mcp   — JSON-RPC 请求分发（支持 application/json 与 text/event-stream）
 *       GET  /mcp   — SSE 服务端进度推送通道（带心跳与任务事件）
 *       DELETE /mcp — 释放 Mcp-Session-Id 会话
 *       GET  /health / /api/jobs / /api/audit — 轻量健康检查与只读运维端点
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import type {
  JsonRpcRequest,
  JsonRpcResponse,
  McpRegisteredTool,
  McpToolCallResult,
  McpToolDefinition,
} from './types.ts';
import { AuditLogger } from './audit-log.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;

export interface McpServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

export interface HttpRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  readBody: (maxBytes?: number) => Promise<string>;
  attachSse: () => void;
  authRequired: boolean;
}

export interface HttpTransportOptions {
  host?: string;
  port?: number;
  apiToken?: string;
  /** 免鉴权公共路由钩子（仅用于极薄静态 Web 壳页面 GET /、GET /ui，绝不返回敏感数据） */
  publicRouteHandler?: (ctx: HttpRouteContext) => Promise<boolean> | boolean;
  /** 已通过 Bearer/X-API-Key 鉴权后的扩展 REST/SSE 路由钩子 */
  authenticatedRouteHandler?: (ctx: HttpRouteContext) => Promise<boolean> | boolean;
  /** 可选只读 REST 回调，供健康检查与极薄 Web 壳直接消费 */
  readOnlyHandlers?: {
    listJobs?: () => unknown;
    getJob?: (jobId: string) => unknown;
    getAudit?: (limit: number) => unknown;
  };
}

export class McpProtocolEngine {
  readonly serverInfo: McpServerInfo;
  readonly audit: AuditLogger;
  private readonly tools = new Map<string, McpRegisteredTool>();
  private readonly sseClients = new Set<http.ServerResponse>();

  constructor(serverInfo: McpServerInfo, audit?: AuditLogger) {
    this.serverInfo = serverInfo;
    this.audit = audit ?? new AuditLogger();
  }

  registerTool(tool: McpRegisteredTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  listToolDefinitions(): McpToolDefinition[] {
    return [...this.tools.values()].map((t) => t.definition);
  }

  /** 向所有已连接 SSE 客户端广播任务进度通知（Streamable HTTP 实时流） */
  broadcastNotification(method: string, params: Record<string, unknown>): void {
    if (this.sseClients.size === 0) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    const frame = `event: message\ndata: ${payload}\n\n`;
    for (const res of [...this.sseClients]) {
      if (res.writableEnded || res.destroyed) {
        this.sseClients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  /** 直接调用工具（供单测与内部编排复用） */
  async invokeTool(
    name: string,
    args: Record<string, unknown> = {},
    transport: 'stdio' | 'http' | 'direct' = 'direct',
    requestId: string | number | null = null,
  ): Promise<McpToolCallResult> {
    const reg = this.tools.get(name);
    if (!reg) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: `未知工具：${name}` }, null, 2) }],
      };
    }

    const started = Date.now();
    try {
      const result = await reg.handler(args, { requestId, transport });
      const joinedText = result.content.map((c) => c.text).join('\n');
      const lines = joinedText ? joinedText.split(/\r?\n/).length : 0;
      this.audit.record({
        timestamp: new Date().toISOString(),
        requestId,
        transport,
        toolName: name,
        durationMs: Date.now() - started,
        ok: !result.isError,
        responseLines: lines,
        responseBytes: Buffer.byteLength(joinedText, 'utf8'),
        argSummary: args,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errText = JSON.stringify({ error: msg }, null, 2);
      this.audit.record({
        timestamp: new Date().toISOString(),
        requestId,
        transport,
        toolName: name,
        durationMs: Date.now() - started,
        ok: false,
        responseLines: errText.split(/\r?\n/).length,
        responseBytes: Buffer.byteLength(errText, 'utf8'),
        argSummary: args,
        meta: { exception: msg },
      });
      return {
        isError: true,
        content: [{ type: 'text', text: errText }],
      };
    }
  }

  /** 处理单条 JSON-RPC 2.0 请求；对于 notification 返回 null */
  async handleJsonRpc(
    raw: unknown,
    transport: 'stdio' | 'http' | 'direct' = 'direct',
  ): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected JSON object' },
      };
    }

    const req = raw as Partial<JsonRpcRequest>;
    const isNotification = req.id === undefined;
    const id = req.id ?? null;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;

    switch (req.method) {
      case 'initialize': {
        const clientVer = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(clientVer)
          ? clientVer
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
              logging: {},
            },
            serverInfo: {
              name: this.serverInfo.name,
              version: this.serverInfo.version,
            },
            instructions: this.serverInfo.instructions,
          },
        };
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: this.listToolDefinitions(),
          },
        };

      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!name) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: missing tool name' },
          };
        }
        if (!this.tools.has(name)) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${name}` },
          };
        }
        const toolResult = await this.invokeTool(name, args, transport, id);
        return {
          jsonrpc: '2.0',
          id,
          result: toolResult,
        };
      }

      default: {
        if (isNotification || req.method.startsWith('notifications/')) {
          return null;
        }
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
      }
    }
  }

  /**
   * 绑定 stdio 传输层：
   *   - 自动兼容 NDJSON（每行一条 JSON，MCP 官方 stdio 标准）与 Content-Length LSP 帧头
   *   - 并发安全处理客户端请求，绝不向 stdout 写非 JSON-RPC 内容
   */
  attachStdio(
    input: Readable = process.stdin,
    output: Writable = process.stdout,
  ): { close: () => void } {
    let buffer = Buffer.alloc(0);
    let closed = false;
    let useContentLengthReply = false;

    const writeResponse = (resp: JsonRpcResponse): void => {
      if (closed || output.destroyed) return;
      const body = JSON.stringify(resp);
      if (useContentLengthReply) {
        const len = Buffer.byteLength(body, 'utf8');
        output.write(`Content-Length: ${len}\r\n\r\n${body}`);
      } else {
        output.write(`${body}\n`);
      }
    };

    const dispatchText = (jsonText: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch (err) {
        writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
        return;
      }
      void this.handleJsonRpc(parsed, 'stdio').then((resp) => {
        if (resp) writeResponse(resp);
      });
    };

    const drainBuffer = (): void => {
      while (buffer.length > 0) {
        // 跳过前导空白
        let start = 0;
        while (start < buffer.length && (buffer[start] === 0x20 || buffer[start] === 0x09 || buffer[start] === 0x0d || buffer[start] === 0x0a)) {
          start += 1;
        }
        if (start > 0) buffer = buffer.subarray(start);
        if (buffer.length === 0) break;

        // 判断是否为 Content-Length 帧模式
        const headPreview = buffer.subarray(0, Math.min(32, buffer.length)).toString('ascii');
        if (/^Content-Length:/i.test(headPreview)) {
          const sepIdx = buffer.indexOf('\r\n\r\n');
          if (sepIdx === -1) break;
          const headerText = buffer.subarray(0, sepIdx).toString('ascii');
          const m = headerText.match(/Content-Length:\s*(\d+)/i);
          if (!m) {
            buffer = buffer.subarray(sepIdx + 4);
            continue;
          }
          const len = Number(m[1]);
          const frameEnd = sepIdx + 4 + len;
          if (buffer.length < frameEnd) break;
          useContentLengthReply = true;
          const payload = buffer.subarray(sepIdx + 4, frameEnd).toString('utf8');
          buffer = buffer.subarray(frameEnd);
          dispatchText(payload);
          continue;
        }

        // 标准 NDJSON 换行模式
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) break;
        const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (line) dispatchText(line);
      }
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buffer = Buffer.concat([buffer, buf]);
      drainBuffer();
    };

    const onEnd = (): void => {
      const rest = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (rest && rest.startsWith('{')) dispatchText(rest);
    };

    input.on('data', onData);
    input.on('end', onEnd);

    return {
      close: () => {
        closed = true;
        input.off('data', onData);
        input.off('end', onEnd);
      },
    };
  }

  /**
   * 启动 Streamable HTTP / SSE 服务端（零外部依赖原生 node:http）
   */
  async startHttpServer(options: HttpTransportOptions = {}): Promise<{
    server: http.Server;
    url: string;
    port: number;
    close: () => Promise<void>;
  }> {
    const host = options.host || process.env.MCP_HOST || '127.0.0.1';
    const port = options.port ?? Number(process.env.MCP_PORT || 8787);
    const apiToken = options.apiToken ?? (process.env.MCP_API_TOKEN || '').trim();
    const sessions = new Set<string>();

    const checkAuth = (req: http.IncomingMessage): boolean => {
      if (!apiToken) return true;
      const authHeader = String(req.headers.authorization || '').trim();
      const xApiKey = String(req.headers['x-api-key'] || '').trim();
      return authHeader === `Bearer ${apiToken}` || xApiKey === apiToken;
    };

    const readJsonBody = (req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> =>
      new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            reject(new Error(`Request body exceeds limit (${maxBytes} bytes)`));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
      });

    const attachSse = (req: http.IncomingMessage, res: http.ServerResponse): void => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`: connected ${this.serverInfo.name}@${this.serverInfo.version}\n\n`);
      this.sseClients.add(res);
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(': ping\n\n');
        }
      }, 15_000);
      heartbeat.unref();
      req.on('close', () => {
        clearInterval(heartbeat);
        this.sseClients.delete(res);
      });
    };

    const server = http.createServer((req, res) => {
      void (async () => {
        const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
        const pathname = reqUrl.pathname;
        const method = req.method || 'GET';
        const routeCtx: HttpRouteContext = {
          req,
          res,
          url: reqUrl,
          pathname,
          method,
          readBody: (maxBytes?: number) => readJsonBody(req, maxBytes),
          attachSse: () => attachSse(req, res),
          authRequired: Boolean(apiToken),
        };

        // 健康探针允许免鉴权访问，便于容器/守护进程探活
        if (method === 'GET' && pathname === '/health') {
          const payload = {
            ok: true,
            server: this.serverInfo.name,
            version: this.serverInfo.version,
            authRequired: Boolean(apiToken),
            webShellUrl: `http://${host}:${(server.address() as AddressInfo | null)?.port ?? port}/`,
            tools: this.listToolDefinitions().map((t) => t.name),
            activeSseClients: this.sseClients.size,
            auditStats: this.audit.stats(),
          };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(payload, null, 2));
          return;
        }

        if (options.publicRouteHandler) {
          const handled = await options.publicRouteHandler(routeCtx);
          if (handled) return;
        }

        if (!checkAuth(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid MCP_API_TOKEN' }));
          return;
        }

        if (options.authenticatedRouteHandler) {
          const handled = await options.authenticatedRouteHandler(routeCtx);
          if (handled) return;
        }

        // 轻量只读 REST 端点（供健康运维与极薄 Web 壳消费）
        if (method === 'GET' && pathname === '/api/jobs' && options.readOnlyHandlers?.listJobs) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ jobs: options.readOnlyHandlers.listJobs() }, null, 2));
          return;
        }
        if (
          method === 'GET' &&
          pathname.startsWith('/api/jobs/') &&
          !pathname.slice('/api/jobs/'.length).includes('/') &&
          options.readOnlyHandlers?.getJob
        ) {
          const jobId = decodeURIComponent(pathname.slice('/api/jobs/'.length));
          const job = options.readOnlyHandlers.getJob(jobId);
          res.writeHead(job ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(job || { error: `Job not found: ${jobId}` }, null, 2));
          return;
        }
        if (method === 'GET' && pathname === '/api/audit') {
          const limit = Number(reqUrl.searchParams.get('limit') || 50);
          const data = options.readOnlyHandlers?.getAudit
            ? options.readOnlyHandlers.getAudit(limit)
            : { stats: this.audit.stats(), recent: this.audit.recent(limit) };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(data, null, 2));
          return;
        }

        // MCP Streamable HTTP 端点 (/mcp)
        if (pathname === '/mcp') {
          if (method === 'DELETE') {
            const sid = String(req.headers['mcp-session-id'] || '');
            if (sid) sessions.delete(sid);
            res.writeHead(204);
            res.end();
            return;
          }

          if (method === 'GET') {
            attachSse(req, res);
            return;
          }

          if (req.method === 'POST') {
            let bodyText: string;
            try {
              bodyText = await readJsonBody(req);
            } catch (err) {
              res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
              return;
            }

            let parsed: unknown;
            try {
              parsed = JSON.parse(bodyText);
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32700, message: 'Parse error: invalid JSON body' },
                }),
              );
              return;
            }

            // 维护 Mcp-Session-Id（initialize 时签发）
            let sessionId = String(req.headers['mcp-session-id'] || '').trim();
            const isInit =
              Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)) &&
              (parsed as Partial<JsonRpcRequest>).method === 'initialize';
            if (isInit && !sessionId) {
              sessionId = crypto.randomUUID();
              sessions.add(sessionId);
            } else if (sessionId) {
              sessions.add(sessionId);
            }

            const responses: JsonRpcResponse[] = [];
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                const resp = await this.handleJsonRpc(item, 'http');
                if (resp) responses.push(resp);
              }
            } else {
              const resp = await this.handleJsonRpc(parsed, 'http');
              if (resp) responses.push(resp);
            }

            const commonHeaders: Record<string, string> = {};
            if (sessionId) commonHeaders['Mcp-Session-Id'] = sessionId;

            if (responses.length === 0) {
              res.writeHead(202, commonHeaders);
              res.end();
              return;
            }

            const accept = String(req.headers.accept || '');
            const wantsSseOnly =
              accept.includes('text/event-stream') && !accept.includes('application/json');
            const outPayload = Array.isArray(parsed) ? responses : responses[0];

            if (wantsSseOnly) {
              res.writeHead(200, {
                ...commonHeaders,
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
              });
              res.end(`event: message\ndata: ${JSON.stringify(outPayload)}\n\n`);
              return;
            }

            res.writeHead(200, {
              ...commonHeaders,
              'Content-Type': 'application/json; charset=utf-8',
            });
            res.end(JSON.stringify(outPayload));
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Not Found: ${req.method} ${pathname}` }));
      })();
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    const actualPort = addr.port;
    const url = `http://${host}:${actualPort}/mcp`;

    return {
      server,
      url,
      port: actualPort,
      close: async () => {
        for (const client of [...this.sseClients]) {
          try {
            client.end();
          } catch {
            // ignore
          }
        }
        this.sseClients.clear();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
}
