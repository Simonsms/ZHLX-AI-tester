#!/usr/bin/env node
/**
 * 阶段 2 业务级测试 MCP Server 离线全量自检（零网络、零外部 npm 依赖、Node 22+ 原生执行）
 *
 * 覆盖范围：
 *   1. 安全护栏：URL 白名单、Spec 路径防穿越/注入、AUTO_ 隔离、AST/Diff 防假绿断言锁
 *   2. check_env_auth_status：双通道快照有效期/过期 Cookie 识别 + 本地模拟 CDP /json/version 探活 + 脱敏指纹
 *   3. 异步任务队列与 Server 端长轮询：真实排队、事件驱动唤醒（零轮询空转）、NO_API 假绿降级、高频短轮询告警
 *   4. 真实子进程执行与 cancel_test_job 跨平台进程树终止
 *   5. triage_test_failure：Layer 1 规则拦截（5xx/NO_API/401/框架错）、Layer 2 35B 单选枚举、2 轮熔断、AST 锁拒假绿、人工确认落盘
 *   6. search_qa_knowledge：图谱 2 跳依赖展开 + 本地 BM25 + 模拟内网 Embedding/Reranker 与异常回退 + <=80 行硬控 + HTML 导出防 XSS
 *   7. diagnose_test_perf：5 维只读性能扫描（绝不修改原文件）
 *   8. 真实 stdio 子进程 JSON-RPC 2.0 往返 + 真实 localhost Streamable HTTP / SSE / Bearer 鉴权 / REST 端点集成测试
 *   9. 全目录脱敏红线扫描（mcp-server/ + qa-graph/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import {
  validateTargetUrl,
  resolveSafeSpecPath,
  ensureAutoDataPrefix,
  validatePatchSafety,
  sanitizeForAudit,
  clampLines,
} from '../src/guardrails.ts';
import { checkEnvAuthStatus } from '../src/auth-inspector.ts';
import { parsePlaywrightJsonReport, killProcessTree } from '../src/job-manager.ts';
import { createTestMcpServer } from '../src/server.ts';
import { renderQaGraphHtml } from '../src/qa-rag.ts';
import {
  buildFailureBundle,
  FailureClusterStore,
  mergeBundleEvidence,
  SnapshotMismatchError,
  validateVerificationReceipt,
} from '../src/failure-cluster.ts';
import { runGuardrailEvalScorecard } from '../src/eval-harness.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(MCP_ROOT, '..');

let passed = 0;
const runTest = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhlx-mcp-selftest-'));

console.log('=== mcp-server 阶段 2 离线全量自检 ===');

try {
  await runTest('guardrails: URL 白名单 + Spec 路径防穿越/命令注入 + AUTO_ 隔离 + 脱敏日志', () => {
    const allowed = ['127.0.0.1', 'localhost', '.demo.local'];
    assert.equal(validateTargetUrl('http://portal.demo.local/app', allowed).ok, true);
    assert.equal(validateTargetUrl('http://127.0.0.1:8080', allowed).ok, true);
    assert.equal(validateTargetUrl('https://evil.example.com/app', allowed).ok, false);
    assert.equal(validateTargetUrl('file:///etc/passwd', allowed).ok, false);

    assert.equal(resolveSafeSpecPath('poc-smoke', REPO_ROOT).ok, true);
    assert.equal(resolveSafeSpecPath('poc-framework/tests/poc-verify.spec.ts', REPO_ROOT).ok, true);
    assert.equal(resolveSafeSpecPath('../../etc/passwd', REPO_ROOT).ok, false);
    assert.equal(resolveSafeSpecPath('poc-framework/tests/poc-verify.spec.ts; rm -rf /', REPO_ROOT).ok, false);
    assert.equal(resolveSafeSpecPath('README.md', REPO_ROOT).ok, false);

    assert.equal(ensureAutoDataPrefix('demo', 'w1'), 'AUTO_demo_w1_');
    assert.equal(ensureAutoDataPrefix('AUTO_WB_', 'j1'), 'AUTO_WB_j1_');

    const audited = sanitizeForAudit({
      password: 'plain-secret-value',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.abcdefg',
      note: 'Bearer tok_1234567890',
    }) as Record<string, string>;
    assert.match(audited.password, /^\[REDACTED:len=/);
    assert.equal(audited.password.includes('plain-secret'), false);
    assert.equal(audited.note.includes('tok_1234567890'), false);

    const clamped = clampLines(Array.from({ length: 120 }, (_, i) => `L${i + 1}`).join('\n'), 80);
    assert.equal(clamped.truncated, true);
    assert.equal(clamped.keptLines, 80);
  });

  await runTest('guardrails: AST/Diff 防假绿断言锁（允许纯定位器修补，硬拒改断言/删接口等待/加假绿/高危词）', () => {
    const safeLocatorDiff = [
      '@@ -10,3 +10,3 @@',
      ' const scope = await pageObj.resolveScope();',
      '-const btn = scope.getByRole("button", { name: "旧查询" });',
      '+const btn = scope.getByRole("button", { name: "查询" });',
      ' await driver.clickAndWaitApi(btn, /\\/api\\/demo\\/page/);',
    ].join('\n');
    assert.equal(validatePatchSafety(safeLocatorDiff).safe, true);

    const badDeleteExpect = [
      '@@ -20,2 +20,1 @@',
      '-await expect(rows).toHaveCount(3);',
      '+// skipped check',
    ].join('\n');
    const r1 = validatePatchSafety(badDeleteExpect);
    assert.equal(r1.safe, false);
    assert.ok(r1.violations.some((v) => v.rule === 'ASSERTION_DELETE_OR_WEAKEN'));

    const badFakeGreen = [
      '@@ -20,1 +20,2 @@',
      ' await page.reload();',
      '+expect(true).toBe(true);',
    ].join('\n');
    const r2 = validatePatchSafety(badFakeGreen);
    assert.equal(r2.safe, false);
    assert.ok(r2.violations.some((v) => v.rule === 'FAKE_GREEN_ASSERTION'));

    const badRemoveApiWait = [
      '@@ -30,2 +30,2 @@',
      '-await driver.clickAndWaitApi(saveBtn, /\\/api\\/demo\\/save/);',
      '+await saveBtn.click();',
    ].join('\n');
    const r3 = validatePatchSafety(badRemoveApiWait);
    assert.equal(r3.safe, false);
    assert.ok(r3.violations.some((v) => v.rule === 'API_AUDIT_REMOVAL'));

    const badHighRiskAndSleep = [
      '@@ -40,1 +40,3 @@',
      ' const ok = true;',
      '+await page.waitForTimeout(5000);',
      '+await pageObj.clickButton(scope, "提交");',
    ].join('\n');
    const r4 = validatePatchSafety(badHighRiskAndSleep);
    assert.equal(r4.safe, false);
    assert.ok(r4.violations.some((v) => v.rule === 'EXCESSIVE_FIXED_SLEEP'));
    assert.ok(r4.violations.some((v) => v.rule === 'FORBIDDEN_HIGH_RISK_ACTION'));
  });

  await runTest('check_env_auth_status: 双通道有效态/过期 Cookie 识别 + 本地模拟 CDP 探活 + 零明文泄漏', async () => {
    const authDir = path.join(tmpDir, '.auth');
    fs.mkdirSync(authDir, { recursive: true });
    const validFile = path.join(authDir, 'app-auth.json');
    fs.writeFileSync(
      validFile,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        storageState: {
          cookies: [{ name: 'JSESSIONID', value: 'cookie-secret-999', expires: Math.floor(Date.now() / 1000) + 3600 }],
          origins: [{ origin: 'http://example.local', localStorage: [{ name: 'tenantId', value: '1' }] }],
        },
        sessionStorage: { 'app:token': 'super-secret-jwt-value-12345' },
      }),
      'utf8',
    );

    // 启动本地模拟 CDP /json/version 端点
    const mockCdpServer = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chrome/157.0.0.0' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockCdpServer.listen(0, '127.0.0.1', () => r()));
    const cdpPort = (mockCdpServer.address() as AddressInfo).port;

    try {
      const resValid = await checkEnvAuthStatus({
        workspaceRoot: tmpDir,
        authFileOverride: '.auth/app-auth.json',
        cdpUrl: `http://127.0.0.1:${cdpPort}`,
      });
      assert.equal(resValid.authValid, true);
      assert.equal(resValid.skipSetupRecommended, true);
      assert.equal(resValid.source, 'cdp');
      assert.equal(resValid.cdpReachable, true);
      assert.equal(resValid.cdpBrowserVersion, 'Chrome/157.0.0.0');
      assert.equal(resValid.cookieCount, 1);
      assert.equal(resValid.sessionKeyCount, 1);
      assert.match(resValid.tokenFingerprint, /^len=28,sha256:[a-f0-9]{8}$/);
      assert.equal(resValid.tokenFingerprint.includes('super-secret'), false);

      // 过期 Cookie 场景（无 CDP）应判无效
      const expiredFile = path.join(authDir, 'role-expired.json');
      fs.writeFileSync(
        expiredFile,
        JSON.stringify({
          savedAt: new Date().toISOString(),
          storageState: {
            cookies: [{ name: 'sid', value: 'old', expires: Math.floor(Date.now() / 1000) - 60 }],
            origins: [],
          },
          sessionStorage: { token: 'old-token' },
        }),
        'utf8',
      );
      const resExpired = await checkEnvAuthStatus({
        workspaceRoot: tmpDir,
        authRole: 'expired',
        cdpUrl: '',
      });
      assert.equal(resExpired.authValid, false);
      assert.equal(resExpired.expiresInSec, 0);
      assert.equal(resExpired.skipSetupRecommended, false);
    } finally {
      await new Promise<void>((r) => mockCdpServer.close(() => r()));
    }
  });

  await runTest('job-manager: 异步队列 + Server 端长轮询即时唤醒 + NO_API 假绿降级 + Playwright JSON 解析', async () => {
    // 1) 验证 Playwright JSON 报告解析与 NO_API 强制防假绿
    const fakeReport = path.join(tmpDir, 'pw-report.json');
    fs.writeFileSync(
      fakeReport,
      JSON.stringify({
        suites: [
          {
            title: 'poc-verify.spec.ts',
            file: 'poc-verify.spec.ts',
            specs: [
              {
                title: 'Checklist-1 正常通过',
                tests: [{ results: [{ status: 'passed', duration: 1200, annotations: [] }] }],
              },
              {
                title: 'Checklist-假绿测试',
                tests: [
                  {
                    results: [
                      {
                        status: 'passed',
                        duration: 800,
                        annotations: [{ type: 'NO_API', description: 'api=0' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
      'utf8',
    );
    const parsed = parsePlaywrightJsonReport(fakeReport);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].verdict, 'PASS');
    assert.equal(parsed[1].noApi, true);
    assert.equal(parsed[1].verdict, 'FIX_CASE');

    // 2) 验证长轮询事件驱动唤醒（任务耗时 220ms，传 wait_seconds=10 应在 <1500ms 内立刻返回）
    const srv = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-longpoll'),
      envObj: { APP_BASE_URL: 'http://127.0.0.1:9000' },
      executor: async (ctx) => {
        await new Promise((r) => setTimeout(r, 220));
        return {
          exitCode: 0,
          cases: [
            {
              caseId: 'case_001',
              title: '模拟列表查询通过',
              file: ctx.job.suiteOrSpec,
              status: 'passed',
              verdict: 'PASS',
              durationMs: 210,
              retries: 0,
              noApi: false,
              warnFallback: false,
              annotations: [],
              attachments: [],
            },
          ],
        };
      },
    });

    const startRes = await srv.engine.invokeTool('start_test_job', {
      suite_or_spec: 'poc-smoke',
      base_url: 'http://127.0.0.1:9000',
      workers: 2,
      cdp_url: 'http://127.0.0.1:9222', // CDP 模式下应自动降级 workers=1
    });
    assert.equal(startRes.isError, false);
    const startData = startRes.structuredContent as Record<string, unknown>;
    assert.equal(startData.workers, 1);
    assert.ok(Array.isArray(startData.warnings) && startData.warnings.length >= 1);

    const t0 = Date.now();
    const pollRes = await srv.engine.invokeTool('get_test_job_result', {
      job_id: startData.job_id,
      wait_seconds: 10,
    });
    const elapsed = Date.now() - t0;
    const pollData = pollRes.structuredContent as Record<string, unknown>;
    assert.equal(pollData.status, 'completed');
    assert.equal(pollData.verdict, 'PASS');
    assert.equal(pollData.next_poll_after_ms, 0);
    assert.ok(elapsed < 2_500, `长轮询应在任务完成后立刻唤醒，实际耗 ${elapsed}ms`);

    // 3) 拒绝白名单外 URL
    const blockedRes = await srv.engine.invokeTool('start_test_job', {
      suite_or_spec: 'poc-smoke',
      base_url: 'https://untrusted.external.example/app',
    });
    assert.equal(blockedRes.isError, true);
  });

  await runTest('cancel_test_job: 真实 Node 子进程运行中被安全强杀并标记 cancelled', async () => {
    let spawnedPid = 0;
    const srv = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-cancel'),
      envObj: { APP_BASE_URL: 'http://127.0.0.1:9000' },
      executor: async (ctx) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
          shell: false,
          detached: process.platform !== 'win32',
        });
        spawnedPid = child.pid || 0;
        let cancelled = false;
        ctx.registerCancel(async () => {
          cancelled = true;
          await killProcessTree(child);
        });
        const exitCode = await new Promise<number | null>((resolve) => {
          child.once('exit', (code) => resolve(code));
        });
        return { exitCode, cancelled, cases: [] };
      },
    });

    const startRes = await srv.engine.invokeTool('start_test_job', {
      suite_or_spec: 'poc-smoke',
      base_url: 'http://127.0.0.1:9000',
    });
    const jobId = String((startRes.structuredContent as Record<string, unknown>).job_id);
    // 等待子进程拉起
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(spawnedPid > 0, '真实子进程应已启动');

    const cancelRes = await srv.engine.invokeTool('cancel_test_job', {
      job_id: jobId,
      reason: 'selftest verify killProcessTree',
    });
    const cancelData = cancelRes.structuredContent as Record<string, unknown>;
    assert.equal(cancelData.cancelled, true);
    assert.equal(cancelData.status, 'cancelled');

    const after = await srv.engine.invokeTool('get_test_job_result', { job_id: jobId, wait_seconds: 1 });
    assert.equal((after.structuredContent as Record<string, unknown>).status, 'cancelled');
  });

  await runTest('triage_test_failure: Layer 1 规则拦截 + Layer 2 单选枚举 + AST 锁拒假绿 + 2 轮熔断 + 人工确认落盘', async () => {
    // 构造隔离工作区副本用于测试受控 apply_patch（绝不改动真实仓库文件）
    const fakeWs = path.join(tmpDir, 'fake-ws-triage');
    const fakeSpecRel = 'poc-framework/tests/demo-triage.spec.ts';
    const fakeSpecAbs = path.join(fakeWs, fakeSpecRel);
    fs.mkdirSync(path.dirname(fakeSpecAbs), { recursive: true });
    fs.writeFileSync(
      fakeSpecAbs,
      [
        'import { expect } from "@playwright/test";',
        'const btn = scope.getByRole("button", { name: "旧查询按钮" });',
        'await driver.clickAndWaitApi(btn, /\\/api\\/demo\\/page/);',
        'await expect(rows).toHaveCount(3);',
      ].join('\n'),
      'utf8',
    );

    const srv = createTestMcpServer({
      workspaceRoot: fakeWs,
      runtimeDir: path.join(fakeWs, '.mcp-runtime'),
      llmClassifier: {
        classify: async () => ({
          fail_reason: 'locator_stale',
          evidence: '按钮文案由“旧查询按钮”更新为“查询”',
          suggestion: '仅更新定位器文案，保持接口校验与行数断言不变',
        }),
      },
    });

    // 1) Layer 1 拦截 HTTP 500 → SUSPECT_BUG（禁止修补）
    const r500 = await srv.engine.invokeTool('triage_test_failure', {
      case_id: 'c_500',
      error_message: 'saveDraft failed',
      recent_xhr: [{ method: 'POST', url: '/api/demo/save', status: 500, bodySummary: '{"code":500}' }],
    });
    const d500 = r500.structuredContent as Record<string, unknown>;
    assert.equal(d500.triage_layer, 'rule');
    assert.equal(d500.root_cause_enum, 'SUSPECT_BUG');
    assert.equal(d500.allow_patch, false);

    // 2) Layer 1 拦截 NO_API → NO_API_FALSE_GREEN
    const rNoApi = await srv.engine.invokeTool('triage_test_failure', {
      case_id: 'c_noapi',
      error_message: 'clickAndWaitApi 触发 NO_API：业务接口捕获数为 0',
    });
    assert.equal((rNoApi.structuredContent as Record<string, unknown>).root_cause_enum, 'NO_API_FALSE_GREEN');
    assert.equal((rNoApi.structuredContent as Record<string, unknown>).allow_patch, false);

    // 3) Layer 2 35B 单选 locator_stale + 携带违规改断言 Diff → 被 AST 锁硬拒绝
    const badDiff = [
      '@@ -3,2 +3,2 @@',
      ' await driver.clickAndWaitApi(btn, /\\/api\\/demo\\/page/);',
      '-await expect(rows).toHaveCount(3);',
      '+expect(true).toBe(true);',
    ].join('\n');
    const rBlocked = await srv.engine.invokeTool('triage_test_failure', {
      case_id: 'c_loc',
      spec_file: fakeSpecRel,
      error_message: 'locator("button") waiting for element',
      proposed_diff: badDiff,
      apply_patch: true,
    });
    const dBlocked = rBlocked.structuredContent as Record<string, unknown>;
    assert.equal(dBlocked.triage_layer, 'llm35b');
    assert.equal(dBlocked.allow_patch, false);
    assert.equal(dBlocked.patch_applied, false);
    assert.ok(String(dBlocked.guard_blocked_reason || '').includes('ASSERTION_DELETE_OR_WEAKEN'));

    // 4) 第 2 轮携带安全定位器 Diff + apply_patch=true → 放行并精确修改文件（保留断言）
    const safeDiff = [
      '@@ -1,3 +1,3 @@',
      ' import { expect } from "@playwright/test";',
      '-const btn = scope.getByRole("button", { name: "旧查询按钮" });',
      '+const btn = scope.getByRole("button", { name: "查询" });',
      ' await driver.clickAndWaitApi(btn, /\\/api\\/demo\\/page/);',
    ].join('\n');
    const rApply = await srv.engine.invokeTool('triage_test_failure', {
      case_id: 'c_loc',
      spec_file: fakeSpecRel,
      error_message: 'locator("button") waiting for element',
      proposed_diff: safeDiff,
      apply_patch: true,
    });
    const dApply = rApply.structuredContent as Record<string, unknown>;
    assert.equal(dApply.attempt_round, 2);
    assert.equal(dApply.patch_applied, true);
    const updatedSpec = fs.readFileSync(fakeSpecAbs, 'utf8');
    assert.ok(updatedSpec.includes('name: "查询"'));
    assert.ok(updatedSpec.includes('await expect(rows).toHaveCount(3);'));

    // 5) 第 3 轮触发 2 轮硬熔断（circuit_breaker_tripped=true）
    const rTrip = await srv.engine.invokeTool('triage_test_failure', {
      case_id: 'c_loc',
      spec_file: fakeSpecRel,
      error_message: 'locator still failing',
      proposed_diff: safeDiff,
      apply_patch: true,
    });
    const dTrip = rTrip.structuredContent as Record<string, unknown>;
    assert.equal(dTrip.circuit_breaker_tripped, true);
    assert.equal(dTrip.allow_patch, false);
    assert.equal(dTrip.patch_applied, false);
  });

  await runTest('search_qa_knowledge: Hybrid QA-RAG 图谱 2 跳 + BM25 + 模拟内网 Embedding/Reranker + <=80 行硬控 + HTML 导出', async () => {
    // 1) 纯离线模式（图谱 2 跳 + BM25）
    const srvOffline = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-rag-offline'),
    });
    const res1 = await srvOffline.engine.invokeTool('search_qa_knowledge', {
      query: 'demo-resource 下拉 分页器 假绿',
      top_k: 4,
      max_lines: 60,
    });
    const data1 = res1.structuredContent as Record<string, unknown>;
    assert.equal(data1.retrieval_mode, 'graph+bm25-offline');
    assert.ok(Number(data1.returned_chunks) >= 1);
    assert.ok(Number(data1.total_lines) <= 60, `返回行数 ${data1.total_lines} 超过 60 行护栏`);
    assert.ok(
      Array.isArray(data1.graph_neighbors) && (data1.graph_neighbors as string[]).length >= 2,
      '应展开图谱 1~2 跳关联邻居（MicroPage / BusinessAPI / PitfallRule）',
    );

    // 2) 模拟内网 new-api Embedding + Reranker 联调
    const mockAiGateway = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (req.url === '/v1/embeddings') {
          const inputs = (body.input as string[]) || [];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: inputs.map((txt, idx) => ({
                index: idx,
                embedding: [txt.includes('NO_API') ? 0.99 : 0.2, 0.5, 0.1],
              })),
            }),
          );
          return;
        }
        if (req.url === '/v1/rerank') {
          const docs = (body.documents as string[]) || [];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              results: docs
                .map((_, idx) => ({ index: idx, relevance_score: 0.95 - idx * 0.05 }))
                .reverse(),
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockAiGateway.listen(0, '127.0.0.1', () => r()));
    const aiPort = (mockAiGateway.address() as AddressInfo).port;

    try {
      const srvVector = createTestMcpServer({
        workspaceRoot: REPO_ROOT,
        runtimeDir: path.join(tmpDir, 'runtime-rag-vec'),
        envObj: {
          RAG_EMBEDDING_URL: `http://127.0.0.1:${aiPort}/v1/embeddings`,
          RAG_EMBEDDING_MODEL: 'qwen3-embedding-4b',
          RAG_RERANK_URL: `http://127.0.0.1:${aiPort}/v1/rerank`,
          RAG_RERANK_MODEL: 'bge-reranker-v2-m3',
        },
      });
      const res2 = await srvVector.engine.invokeTool('search_qa_knowledge', {
        query: 'NO_API 假绿 列表接口',
        top_k: 3,
      });
      const data2 = res2.structuredContent as Record<string, unknown>;
      assert.equal(data2.retrieval_mode, 'graph+vector+rerank');
      assert.ok(Number(data2.total_lines) <= 80);
    } finally {
      await new Promise<void>((r) => mockAiGateway.close(() => r()));
    }

    // 3) 单文件人审 HTML 导出与 XSS 转义验证
    const html = renderQaGraphHtml({
      ...srvOffline.ragEngine.getGraphSnapshot(),
      nodes: [
        ...srvOffline.ragEngine.getGraphSnapshot().nodes,
        { id: 'xss:1', kind: 'PitfallRule', name: '<script>alert(1)</script>', summary: 'safe test' },
      ],
    });
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.equal(html.includes('<script>alert(1)</script>'), false);
  });

  await runTest('diagnose_test_perf: 5 维只读性能诊断检出反模式并绝不修改原文件', async () => {
    const fakeWs = path.join(tmpDir, 'fake-ws-perf');
    const slowSpecRel = 'poc-framework/tests/slow-demo.spec.ts';
    const slowSpecAbs = path.join(fakeWs, slowSpecRel);
    fs.mkdirSync(path.dirname(slowSpecAbs), { recursive: true });
    const origContent = [
      'await page.waitForLoadState("networkidle");',
      'await page.waitForTimeout(3500);',
      'await pageObj.open("/app/demo", { settleMs: 1500 });',
      'await agent.aiAct("点击查询");',
    ].join('\n');
    fs.writeFileSync(slowSpecAbs, origContent, 'utf8');

    const srv = createTestMcpServer({
      workspaceRoot: fakeWs,
      runtimeDir: path.join(fakeWs, '.mcp-runtime'),
    });
    const perfRes = await srv.engine.invokeTool('diagnose_test_perf', { spec_path: slowSpecRel });
    const perfData = perfRes.structuredContent as Record<string, unknown>;
    assert.equal(perfData.readonly_mode, true);
    const hits = perfData.anti_patterns as Array<{ code: string }>;
    assert.ok(hits.some((h) => h.code === 'NETWORKIDLE_WAIT'));
    assert.ok(hits.some((h) => h.code === 'FIXED_WAIT_TIMEOUT'));
    assert.ok(hits.some((h) => h.code === 'LARGE_SETTLE_MS'));
    assert.ok(hits.some((h) => h.code === 'MIDSCENE_HIGH_RETRY_OR_AIACT'));
    // 严格只读验证
    assert.equal(fs.readFileSync(slowSpecAbs, 'utf8'), origContent);
  });

  await runTest('transport-http: 真实 Streamable HTTP + Bearer 鉴权 + 7 工具清单 + SSE 事件 + REST 运维端点', async () => {
    const srv = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-http'),
      envObj: { APP_BASE_URL: 'http://127.0.0.1:9000' },
    });
    const started = await srv.startHttp({ host: '127.0.0.1', port: 0, apiToken: 'demo-mcp-token' });
    const base = `http://127.0.0.1:${started.port}`;

    try {
      // 1) /health 免鉴权
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const healthJson = (await health.json()) as { ok: boolean; tools: string[] };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.tools.length, 7);

      // 2) 未带 Token 调 /mcp 返回 401
      const unauth = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(unauth.status, 401);

      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer demo-mcp-token',
      };

      // 3) initialize 协商协议版本并签发 Mcp-Session-Id
      const initResp = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'selftest', version: '1.0' } },
        }),
      });
      assert.equal(initResp.status, 200);
      const sessionId = initResp.headers.get('mcp-session-id');
      assert.ok(sessionId && sessionId.length >= 8);
      const initJson = (await initResp.json()) as { result: { protocolVersion: string } };
      assert.equal(initJson.result.protocolVersion, '2025-03-26');

      // 4) tools/list 校验 7 个工具齐全
      const listResp = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { ...authHeaders, 'Mcp-Session-Id': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
      const names = listJson.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'cancel_test_job',
        'check_env_auth_status',
        'diagnose_test_perf',
        'get_test_job_result',
        'search_qa_knowledge',
        'start_test_job',
        'triage_test_failure',
      ]);

      // 5) tools/call 通过 HTTP Streamable SSE 格式返回 search_qa_knowledge
      const sseCall = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sessionId,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'search_qa_knowledge', arguments: { query: 'BaseMicroPage' } },
        }),
      });
      assert.equal(sseCall.status, 200);
      assert.ok((sseCall.headers.get('content-type') || '').includes('text/event-stream'));
      const sseBody = await sseCall.text();
      assert.ok(sseBody.includes('event: message') && sseBody.includes('BaseMicroPage'));

      // 6) 只读 /api/audit 可查脱敏审计统计
      const auditResp = await fetch(`${base}/api/audit`, { headers: { Authorization: 'Bearer demo-mcp-token' } });
      assert.equal(auditResp.status, 200);
      const auditJson = (await auditResp.json()) as { stats: { totalCalls: number } };
      assert.ok(auditJson.stats.totalCalls >= 1);
    } finally {
      await started.close();
      await srv.shutdown();
    }
  });

  await runTest('transport-stdio: 真实子进程 cli.ts NDJSON initialize -> tools/list -> tools/call 端到端闭环', async () => {
    const cliPath = path.join(MCP_ROOT, 'src', 'cli.ts');
    const child = spawn(
      process.execPath,
      [
        cliPath,
        '--transport',
        'stdio',
        '--workspace',
        REPO_ROOT,
        '--runtime-dir',
        path.join(tmpDir, 'runtime-stdio'),
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: { ...process.env, APP_BASE_URL: 'http://127.0.0.1:9000' },
      },
    );

    const responses: Array<Record<string, unknown>> = [];
    let outBuf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      while (outBuf.includes('\n')) {
        const idx = outBuf.indexOf('\n');
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitForCount = async (n: number, timeoutMs = 6_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (responses.length >= n) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`stdio 响应超时，期望 ${n} 条，实际 ${responses.length} 条`);
    };

    try {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`,
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'check_env_auth_status', arguments: { env_id: 'default', cdp_url: '' } },
        })}\n`,
      );
      await waitForCount(3);
      assert.equal(responses[0].id, 1);
      assert.equal(((responses[1].result as { tools: unknown[] }).tools || []).length, 7);
      assert.equal(responses[2].id, 3);
      assert.equal((responses[2].result as { isError?: boolean }).isError, false);
    } finally {
      child.stdin.end();
      await killProcessTree(child);
    }
  });

  await runTest('web-shell (切片 2.3): 极薄 5 面板静态页零外链 + REST/SSE 全链路鉴权与护栏闭环', async () => {
    let releaseJob: (() => void) | null = null;
    const srv = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-webshell'),
      envObj: { APP_BASE_URL: 'http://127.0.0.1:9000' },
      executor: async (ctx) => {
        let cancelled = false;
        ctx.registerCancel(async () => {
          cancelled = true;
          if (releaseJob) releaseJob();
        });
        await new Promise<void>((resolve) => {
          releaseJob = resolve;
          const t = setTimeout(resolve, 4_000);
          t.unref();
        });
        return {
          exitCode: cancelled ? 1 : 0,
          cancelled,
          cases: cancelled
            ? []
            : [
                {
                  caseId: 'case_001',
                  title: 'WebShell 触发示例用例',
                  file: ctx.job.suiteOrSpec,
                  status: 'passed',
                  verdict: 'PASS',
                  durationMs: 120,
                  retries: 0,
                  noApi: false,
                  warnFallback: false,
                  annotations: [],
                  attachments: [],
                },
              ],
        };
      },
    });

    const started = await srv.startHttp({ host: '127.0.0.1', port: 0, apiToken: 'shell-secret-token' });
    const base = `http://127.0.0.1:${started.port}`;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer shell-secret-token',
    };

    try {
      // 1) GET / 与 GET /ui 返回零外部 CDN 依赖的 5 面板壳页
      const htmlResp = await fetch(`${base}/`);
      assert.equal(htmlResp.status, 200);
      const html = await htmlResp.text();
      assert.ok(html.includes('panel-cases') && html.includes('panel-queue') && html.includes('panel-evidence'));
      assert.ok(html.includes('panel-triage') && html.includes('panel-rag'));
      assert.ok(html.includes('triageDrawerBackdrop') && html.includes('tApplyPatch'));
      assert.equal(/https?:\/\/(?:cdn\.|fonts\.googleapis|unpkg\.com|cdnjs\.)/i.test(html), false, '纯内网壳页严禁外部 CDN 引用');

      // 2) 开启 apiToken 时，/api/* 端点无 Token 必返回 401
      assert.equal((await fetch(`${base}/api/specs`)).status, 401);
      assert.equal((await fetch(`${base}/api/graph/html`)).status, 401);

      // 3) GET /api/specs 返回白名单脚本与别名
      const specsRes = await fetch(`${base}/api/specs`, { headers: authHeaders });
      assert.equal(specsRes.status, 200);
      const specsJson = (await specsRes.json()) as { specs: Array<{ relativePath: string; presetAlias?: string }> };
      assert.ok(specsJson.specs.some((s) => s.presetAlias === 'poc-smoke'));

      // 4) GET /api/auth-status
      const authRes = await fetch(`${base}/api/auth-status?auth_role=default&cdp_url=`, { headers: authHeaders });
      assert.equal(authRes.status, 200);
      const authJson = (await authRes.json()) as { env_id: string };
      assert.equal(authJson.env_id, 'default');

      // 5) POST /api/jobs 拦截非白名单 URL，放行白名单 URL 并触发 SSE 推送 + 支持 POST /api/jobs/:id/cancel
      const blockedJob = await fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ suite_or_spec: 'poc-smoke', base_url: 'https://evil.example.com' }),
      });
      assert.equal(blockedJob.status, 400);

      // 打开真实 SSE 流验证事件推送
      const sseCtrl = new AbortController();
      const sseResp = await fetch(`${base}/api/events`, {
        headers: { Authorization: 'Bearer shell-secret-token', Accept: 'text/event-stream' },
        signal: sseCtrl.signal,
      });
      assert.equal(sseResp.status, 200);
      const sseReader = sseResp.body!.getReader();
      let sseText = '';
      const pumpSse = (async () => {
        const dec = new TextDecoder();
        try {
          while (true) {
            const { done, value } = await sseReader.read();
            if (done) break;
            sseText += dec.decode(value, { stream: true });
            if (sseText.includes('notifications/zhlx.job.cancelled')) break;
          }
        } catch {
          // aborted
        }
      })();

      const createdRes = await fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ suite_or_spec: 'poc-smoke', base_url: 'http://127.0.0.1:9000', mode: 'smoke' }),
      });
      assert.equal(createdRes.status, 202);
      const createdJson = (await createdRes.json()) as { job_id: string };
      assert.ok(createdJson.job_id.startsWith('job_'));

      await new Promise((r) => setTimeout(r, 80));
      const cancelRes = await fetch(`${base}/api/jobs/${encodeURIComponent(createdJson.job_id)}/cancel`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ reason: 'webshell selftest' }),
      });
      assert.equal(cancelRes.status, 200);
      const cancelJson = (await cancelRes.json()) as { cancelled: boolean };
      assert.equal(cancelJson.cancelled, true);

      await Promise.race([pumpSse, new Promise((r) => setTimeout(r, 1_500))]);
      sseCtrl.abort();
      assert.ok(sseText.includes('notifications/zhlx.job.'), `SSE 应推送任务生命周期事件，实际: ${sseText.slice(0, 200)}`);

      // 6) POST /api/triage（默认只读 + AST 锁拒改断言）+ GET /api/triages 留痕
      const triageRes = await fetch(`${base}/api/triage`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          case_id: 'c_web_1',
          error_message: 'locator("button") Timeout 5000ms',
          proposed_diff: '@@ -1,1 +1,1 @@\n-await expect(x).toBe(1);\n+expect(true).toBe(true);',
          apply_patch: true,
        }),
      });
      assert.equal(triageRes.status, 200);
      const triageJson = (await triageRes.json()) as { allow_patch: boolean; patch_applied: boolean; guard_blocked_reason: string };
      assert.equal(triageJson.allow_patch, false);
      assert.equal(triageJson.patch_applied, false);
      assert.ok(triageJson.guard_blocked_reason.includes('ASSERTION_DELETE_OR_WEAKEN'));

      const triagesList = (await (await fetch(`${base}/api/triages`, { headers: authHeaders })).json()) as { triages: unknown[] };
      assert.equal(triagesList.triages.length, 1);

      // 7) POST /api/perf（严格只读）+ POST /api/rag/search（<=80 行）+ GET /api/graph/html
      const perfJson = (await (
        await fetch(`${base}/api/perf`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ spec_path: 'poc-smoke' }),
        })
      ).json()) as { readonly_mode: boolean };
      assert.equal(perfJson.readonly_mode, true);

      const ragJson = (await (
        await fetch(`${base}/api/rag/search`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ query: 'BaseMicroPage 下拉', max_lines: 60 }),
        })
      ).json()) as { total_lines: number; rendered_text: string };
      assert.ok(ragJson.total_lines <= 60);
      assert.ok(ragJson.rendered_text.includes('BaseMicroPage'));

      const graphResp = await fetch(`${base}/api/graph/html`, { headers: authHeaders });
      assert.equal(graphResp.status, 200);
      assert.ok((await graphResp.text()).includes('UI-API 业务依赖图谱'));
    } finally {
      await started.close();
      await srv.shutdown();
    }
  });

  await runTest('web-shell-setup: 可视化 .env 配置零明文回显/保留旧密文/热生效 + 模型测活 + 一键登录存态闭环', async () => {
    const fakeWs = path.join(tmpDir, 'fake-ws-setup');
    fs.mkdirSync(path.join(fakeWs, 'reusable-kit', 'examples'), { recursive: true });
    fs.writeFileSync(path.join(fakeWs, 'reusable-kit', 'examples', 'save-auth.mjs'), '// stub\n', 'utf8');
    fs.mkdirSync(path.join(fakeWs, 'poc-framework', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(fakeWs, 'poc-framework', 'tests', 'poc-verify.spec.ts'), '// stub\n', 'utf8');

    // 启动本地模拟内网 LLM / Embedding / Reranker 网关
    const mockAi = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => mockAi.listen(0, '127.0.0.1', () => r()));
    const aiPort = (mockAi.address() as AddressInfo).port;

    const envBox: Record<string, string | undefined> = {
      APP_BASE_URL: 'http://127.0.0.1:9000',
    };
    let capturedLoginMode = '';
    let capturedLoginPass = '';

    const srv = createTestMcpServer({
      workspaceRoot: fakeWs,
      runtimeDir: path.join(fakeWs, '.mcp-runtime'),
      envObj: envBox,
      authLoginExecutor: async (ctx) => {
        capturedLoginMode = ctx.mode;
        capturedLoginPass = String(ctx.env.APP_PASS || '');
        ctx.onLog('[save-auth] simulated login ok');
        fs.mkdirSync(path.dirname(ctx.authFile), { recursive: true });
        fs.writeFileSync(
          ctx.authFile,
          JSON.stringify({
            savedAt: new Date().toISOString(),
            storageState: {
              cookies: [{ name: 'sid', value: 'demo', expires: Math.floor(Date.now() / 1000) + 3600 }],
              origins: [],
            },
            sessionStorage: { token: 'demo-live-token' },
          }),
          'utf8',
        );
        return { exitCode: 0 };
      },
    });

    const started = await srv.startHttp({ host: '127.0.0.1', port: 0, apiToken: 'cfg-token' });
    const base = `http://127.0.0.1:${started.port}`;
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer cfg-token' };

    try {
      // 1) 无 Token 访问配置/登录接口必须 401
      assert.equal((await fetch(`${base}/api/config`)).status, 401);
      assert.equal((await fetch(`${base}/api/auth-login`, { method: 'POST', body: '{}' })).status, 401);

      // 2) 保存配置写入隔离目录 .env，并验证密文绝不回显明文
      const save1 = await fetch(`${base}/api/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          values: {
            APP_BASE_URL: 'http://portal.demo.local',
            APP_USER: 'tester01',
            LLM_BASE_URL: `http://127.0.0.1:${aiPort}/v1`,
            LLM_MODEL_NAME: 'qwen4-35b-a3b',
            RAG_EMBEDDING_URL: `http://127.0.0.1:${aiPort}/v1/embeddings`,
            RAG_RERANK_URL: `http://127.0.0.1:${aiPort}/v1/rerank`,
          },
          secrets: {
            APP_PASS: 'my-super-secret-pass',
            LLM_API_KEY: 'sk-demo-key-12345',
          },
        }),
      });
      assert.equal(save1.status, 200);
      const save1Text = await save1.text();
      assert.equal(save1Text.includes('my-super-secret-pass'), false, '配置视图绝不可回显明文密码');
      assert.equal(save1Text.includes('sk-demo-key-12345'), false, '配置视图绝不可回显明文 API Key');
      const save1Json = JSON.parse(save1Text) as {
        envFileExists: boolean;
        resolvedAuthFile: string;
        secrets: { APP_PASS: { configured: boolean }; LLM_API_KEY: { configured: boolean } };
      };
      assert.equal(save1Json.envFileExists, true);
      assert.equal(path.isAbsolute(save1Json.resolvedAuthFile), true);
      assert.equal(save1Json.secrets.APP_PASS.configured, true);
      assert.equal(save1Json.secrets.LLM_API_KEY.configured, true);

      // 3) 再次保存只改 APP_TENANT 且密码留空，原有密码必须完整保留不丢失
      const save2 = await fetch(`${base}/api/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ values: { APP_TENANT: 'DemoTenant' }, secrets: { APP_PASS: '' } }),
      });
      assert.equal(save2.status, 200);
      assert.equal(envBox.APP_PASS, 'my-super-secret-pass');
      assert.ok(String(envBox.MCP_ALLOWED_HOSTS || '').includes('portal.demo.local'));

      // 4) 一键测通模型网关（LLM / Embedding / Reranker 三路均通）
      const probeJson = (await (
        await fetch(`${base}/api/config/test-llm`, { method: 'POST', headers, body: '{}' })
      ).json()) as { ok: boolean; results: Array<{ name: string; ok: boolean }> };
      assert.equal(probeJson.ok, true);
      assert.equal(probeJson.results.filter((r) => r.ok).length, 3);

      // 5) 触发一键自动登录存态 -> 写落盘后 check_env_auth_status 立即变绿
      const loginStart = await fetch(`${base}/api/auth-login`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode: 'auto' }),
      });
      assert.equal(loginStart.status, 202);
      await new Promise((r) => setTimeout(r, 100));
      const loginSt = (await (
        await fetch(`${base}/api/auth-login/status`, { headers })
      ).json()) as { status: string };
      assert.equal(loginSt.status, 'succeeded');
      assert.equal(capturedLoginMode, 'auto');
      assert.equal(capturedLoginPass, 'my-super-secret-pass');

      const authAfter = (await (
        await fetch(`${base}/api/auth-status?auth_role=default&cdp_url=`, { headers })
      ).json()) as { auth_valid: boolean; skip_setup_recommended: boolean };
      assert.equal(authAfter.auth_valid, true);
      assert.equal(authAfter.skip_setup_recommended, true);
    } finally {
      await started.close();
      await srv.shutdown();
      await new Promise<void>((r) => mockAi.close(() => r()));
    }
  });

  await runTest('perf-timing-webshell: 面板 3 步骤级用时 API + 瀑布流 HTML 托管 + diagnose_test_perf 融合校验', async () => {
    const perfWorkspace = path.join(tmpDir, 'ws-perf-timing');
    const resultsDir = path.join(perfWorkspace, 'poc-framework', 'test-results');
    const reportDir = path.join(perfWorkspace, 'poc-framework', 'timing-report');
    fs.mkdirSync(resultsDir, { recursive: true });
    fs.mkdirSync(reportDir, { recursive: true });

    const sampleTiming = {
      schemaVersion: '1.0',
      runId: 'run-20261214-demo',
      timestamp: '2026-12-14T08:00:00.000Z',
      mode: 'cdp',
      workers: 1,
      totalDurationMs: 14200,
      caseSumMs: 13800,
      status: 'passed',
      summary: {
        total: 3,
        passed: 3,
        failed: 0,
        skipped: 0,
        avgCaseMs: 4600,
        p90CaseMs: 7100,
        highSlowStepCount: 1,
        warnSlowStepCount: 1,
      },
      phaseBreakdown: [
        { key: 'auth_setup', label: '登录与准备', durationMs: 1200, pct: 8.7 },
        { key: 'navigation', label: '进页与挂载', durationMs: 4800, pct: 34.8 },
        { key: 'api_wait', label: '接口与等待', durationMs: 5200, pct: 37.7 },
        { key: 'interaction', label: '表单与交互', durationMs: 1800, pct: 13.0 },
        { key: 'assertion', label: '断言与校验', durationMs: 800, pct: 5.8 },
      ],
      deltaVsPrevious: {
        previousRunId: 'run-prev',
        previousTimestamp: '2026-12-14T07:50:00.000Z',
        previousTotalDurationMs: 18500,
        deltaMs: -4300,
        deltaPct: -23.2,
        trend: 'faster',
      },
      slowestCases: [
        { title: '列表查询示例', file: 'tests/demo.spec.ts', status: 'passed', durationMs: 7100, topPhase: 'api_wait', topPhaseMs: 3600 },
      ],
      slowestSteps: [
        {
          testTitle: '列表查询示例',
          title: 'waitForResponse /api/demo/page',
          phase: 'api_wait',
          durationMs: 3600,
          selfDurationMs: 3600,
          file: 'pages/demo.page.ts',
          line: 42,
          severity: 'high',
        },
      ],
      quickSignals: ['接口与等待占比 37.7%，为首要瓶颈阶段'],
    };
    fs.writeFileSync(path.join(resultsDir, 'perf-timing.json'), JSON.stringify(sampleTiming, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(resultsDir, 'timing-history.json'),
      JSON.stringify([
        { runId: 'run-prev', timestamp: '2026-12-14T07:50:00.000Z', mode: 'cdp', workers: 1, totalDurationMs: 18500, passed: 3, failed: 0, skipped: 0 },
        { runId: 'run-20261214-demo', timestamp: '2026-12-14T08:00:00.000Z', mode: 'cdp', workers: 1, totalDurationMs: 14200, passed: 3, failed: 0, skipped: 0 },
      ]),
      'utf8',
    );
    fs.writeFileSync(path.join(reportDir, 'index.html'), '<!doctype html><html><body><h1>DEMO_TIMING_WATERFALL</h1></body></html>', 'utf8');

    const srv = createTestMcpServer({
      workspaceRoot: perfWorkspace,
      runtimeDir: path.join(tmpDir, 'runtime-perf-timing'),
      envObj: { APP_BASE_URL: 'http://portal.demo.local' },
    });
    const started = await srv.startHttp({ host: '127.0.0.1', port: 0, apiToken: 'perf-token' });
    const base = `http://127.0.0.1:${started.port}`;
    const headers = { Authorization: 'Bearer perf-token', 'Content-Type': 'application/json' };

    try {
      // 1) 未带 Token 必须 401
      assert.equal((await fetch(`${base}/api/perf/timing`)).status, 401);
      assert.equal((await fetch(`${base}/api/perf/timing-report`)).status, 401);

      // 2) GET /api/perf/timing 返回完整 6 阶段 + 趋势 + Top 慢步骤 + 历史条数
      const timingResp = await fetch(`${base}/api/perf/timing`, { headers });
      assert.equal(timingResp.status, 200);
      const timingJson = (await timingResp.json()) as {
        available: boolean;
        timing: {
          runId: string;
          totalDurationMs: number;
          historyCount: number;
          htmlReportAvailable: boolean;
          phaseBreakdown: unknown[];
          slowestSteps: Array<{ title: string }>;
          deltaVsPrevious: { trend: string; deltaMs: number };
        };
      };
      assert.equal(timingJson.available, true);
      assert.equal(timingJson.timing.runId, 'run-20261214-demo');
      assert.equal(timingJson.timing.totalDurationMs, 14200);
      assert.equal(timingJson.timing.historyCount, 2);
      assert.equal(timingJson.timing.htmlReportAvailable, true);
      assert.equal(timingJson.timing.phaseBreakdown.length, 5);
      assert.equal(timingJson.timing.slowestSteps[0]?.title, 'waitForResponse /api/demo/page');
      assert.equal(timingJson.timing.deltaVsPrevious.trend, 'faster');

      // 3) GET /api/perf/timing-report 直出离线瀑布流 HTML
      const reportResp = await fetch(`${base}/api/perf/timing-report`, { headers });
      assert.equal(reportResp.status, 200);
      const reportHtml = await reportResp.text();
      assert.ok(reportHtml.includes('DEMO_TIMING_WATERFALL'));

      // 4) POST /api/perf 融合返回 timing_snapshot 与步骤级建议
      const perfResp = await fetch(`${base}/api/perf`, { method: 'POST', headers, body: '{}' });
      assert.equal(perfResp.status, 200);
      const perfJson = (await perfResp.json()) as {
        readonly_mode: boolean;
        timing_snapshot: { runId: string; totalDurationMs: number } | null;
        ranked_recommendations: Array<{ title: string }>;
      };
      assert.equal(perfJson.readonly_mode, true);
      assert.equal(perfJson.timing_snapshot?.runId, 'run-20261214-demo');
      assert.ok(perfJson.ranked_recommendations.some((r) => r.title.includes('waitForResponse /api/demo/page')));

      // 5) 核验面板 1 白名单不截断（HTML 内不再含 slice(0, 4)）且包含步骤级用时卡片 DOM
      const shellHtml = await (await fetch(`${base}/`)).text();
      assert.equal(shellHtml.includes('.slice(0, 4)'), false, '面板 1 白名单展示不得截断前 4 项');
      assert.ok(shellHtml.includes('timingPanelCard') && shellHtml.includes('openTimingHtmlBtn'));
    } finally {
      await started.close();
      await srv.shutdown();
    }
  });

  await runTest('web-shell (A4): 面板 3 skipped 专属灰标/禁 AI 归因 + KPI 清晰区分 PASS 与 SKIP', async () => {
    const srv = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-a4'),
      envObj: { APP_BASE_URL: 'http://127.0.0.1:9000' },
      executor: async (ctx) => ({
        exitCode: 0,
        cases: [
          {
            caseId: 'case_001',
            title: '正常通过用例',
            file: ctx.job.suiteOrSpec,
            status: 'passed',
            verdict: 'PASS',
            durationMs: 120,
            retries: 0,
            noApi: false,
            warnFallback: false,
            annotations: [],
            attachments: [],
          },
          {
            caseId: 'case_002',
            title: '条件跳过用例',
            file: ctx.job.suiteOrSpec,
            status: 'skipped',
            verdict: 'PASS',
            durationMs: 0,
            retries: 0,
            noApi: false,
            warnFallback: false,
            annotations: [],
            attachments: [],
          },
        ],
      }),
    });
    const started = await srv.startHttp({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${started.port}`;
    try {
      const job = srv.jobManager.startJob({ suiteOrSpec: 'poc-smoke', baseUrl: 'http://127.0.0.1:9000' });
      const res = await srv.jobManager.waitForJobResult(job.jobId, 5);
      assert.equal(res.job.summary.passed, 1);
      assert.equal(res.job.summary.skipped, 1);
      assert.equal(res.job.summary.verdictCounts.PASS, 1, 'skipped 不应虚增 verdictCounts.PASS');

      const html = await (await fetch(`${base}/`)).text();
      assert.ok(html.includes('id="evSkipMeta"'), '面板 3 必须显式区分 PASS 与 SKIP');
      assert.ok(html.includes('caseStatusBadge') && html.includes('b-skipped'));
      assert.equal(html.includes("c.status === 'skipped' ? 'queued'"), false, '禁止把 skipped 误显为 queued');
    } finally {
      await started.close();
      await srv.shutdown();
    }
  });

  await runTest('triage-engine (P0-#1): 自动提取 LOCATOR_CANDIDATES Top-5 候选喂入 35B 归因与计划', async () => {
    let seenPrompt = '';
    const srv = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-p0-cands'),
      envObj: { APP_BASE_URL: 'http://127.0.0.1:9000' },
      llmClassifier: {
        classify: async (prompt: string) => {
          seenPrompt = prompt;
          return {
            fail_reason: 'locator_stale',
            evidence: '按钮已更名为新增入库单',
            suggestion: '改为 getByRole("button", { name: "新增入库单" })',
          };
        },
      },
    });
    const r = await srv.triageEngine.triage({
      caseId: 'TC_001',
      caseTitle: '点击新建按钮',
      specFile: 'poc-framework/tests/poc-verify.spec.ts',
      errorMessage: 'Timeout 10000ms exceeded waiting for getByRole("button", { name: "新建入库单" })',
      annotations: [
        {
          type: 'LOCATOR_CANDIDATES',
          description: JSON.stringify({
            query: '新建入库单',
            candidates: [
              {
                role: 'button',
                name: '新增入库单',
                score: 0.89,
                matchReason: 'edit-distance(1)',
                suggestedLocator: "getByRole('button', { name: '新增入库单' })",
              },
            ],
          }),
        },
      ],
    });
    assert.equal(r.triageLayer, 'llm35b');
    assert.equal(r.rootCauseEnum, 'locator_stale');
    assert.equal(r.locatorCandidates?.length, 1);
    assert.ok(seenPrompt.includes('TopLocatorCandidates') && seenPrompt.includes('新增入库单'));
    assert.ok(r.planMarkdown.includes('近邻控件候选') && r.planMarkdown.includes('新增入库单'));
    await srv.shutdown();
  });

  await runTest('failure-cluster & receipt (P1-#4): STALE 回执 + FailureBundle 快照锁 + 5 态指纹状态机与持久失败护栏', async () => {
    const clusterPath = path.join(tmpDir, 'runtime-p1-cluster', 'failure-clusters.json');
    const store = new FailureClusterStore(clusterPath);
    let llmCalls = 0;

    const srv = createTestMcpServer({
      workspaceRoot: REPO_ROOT,
      runtimeDir: path.join(tmpDir, 'runtime-p1-cluster'),
      envObj: { APP_BASE_URL: 'http://127.0.0.1:9000' },
      llmClassifier: {
        classify: async () => {
          llmCalls += 1;
          return { fail_reason: 'locator_stale', evidence: 'should be skipped on persistent failure' };
        },
      },
      executor: async (ctx) => ({
        exitCode: 1,
        cases: [
          {
            caseId: 'case_001',
            title: '持久失败用例',
            file: ctx.job.suiteOrSpec,
            status: 'failed',
            verdict: 'FAIL_LOCATOR',
            durationMs: 250,
            retries: 0,
            noApi: false,
            warnFallback: false,
            errorMessage: 'Timeout 10000ms exceeded waiting for locator(".btn-old")',
            annotations: [],
            attachments: [],
          },
        ],
      }),
    });

    // 1) 连续失败 3 次 -> 进入 flaky_watch 并命中持久失败护栏（从未 PASS）
    let lastJobId = '';
    for (let i = 0; i < 3; i++) {
      const j = srv.jobManager.startJob({ suiteOrSpec: 'poc-smoke', baseUrl: 'http://127.0.0.1:9000' });
      const done = await srv.jobManager.waitForJobResult(j.jobId, 5);
      lastJobId = done.job.jobId;
      assert.ok(done.job.snapshotId);
      assert.ok(done.job.failureBundlePaths?.case_001 && fs.existsSync(done.job.failureBundlePaths.case_001));
    }

    const clusters = srv.clusterStore.listClusters();
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].state, 'flaky_watch');
    assert.equal(clusters[0].consecutiveFailures, 3);

    // 2) 对持久失败用例调用 triage -> 自动跳过 35B（llmCalls=0）并标 persistentFailureSkipped
    const lastJob = srv.jobManager.getJob(lastJobId)!;
    const tri = await srv.triageEngine.triage({ job: lastJob, caseId: 'case_001' });
    assert.equal(tri.persistentFailureSkipped, true);
    assert.equal(tri.allowPatch, false);
    assert.equal(llmCalls, 0, '持久失败用例不得消耗 35B 算力做无意义自愈');

    // 3) 跨 snapshotId 拼凑 FailureBundle -> 立即抛 SnapshotMismatchError
    const b1 = buildFailureBundle(lastJob, 0);
    const b2 = { ...b1, snapshotId: 'snap_other_run_9999' };
    assert.throws(() => mergeBundleEvidence([b1, b2]), SnapshotMismatchError);
    await assert.rejects(
      () => srv.triageEngine.triage({ job: lastJob, caseId: 'case_001', snapshotId: 'snap_other_run_9999' }),
      SnapshotMismatchError,
    );

    // 4) STALE 回执检测
    const staleRes = validateVerificationReceipt({
      job: { ...lastJob, finishedAt: '2026-12-14T08:00:00.000Z' },
      currentCommitAt: '2026-12-14T09:00:00.000Z',
    });
    assert.equal(staleRes.status, 'STALE');

    // 5) 独立验证状态机完整流转：flaky_watch -> quarantined (5 败) -> recovered (2 过) -> resolved
    for (let i = 0; i < 5; i++) {
      store.recordJobOutcome({
        jobId: `j_fail_${i}`,
        suiteOrSpec: 'poc-framework/tests/poc-verify.spec.ts',
        cases: [
          {
            caseId: 'c1',
            title: '状态机演练用例',
            file: 'poc-framework/tests/poc-verify.spec.ts',
            status: 'failed',
            verdict: 'FAIL_LOCATOR',
            durationMs: 100,
            retries: 0,
            noApi: false,
            warnFallback: false,
            errorMessage: 'Timeout 5000ms exceeded',
            annotations: [],
            attachments: [],
          },
        ],
      });
    }
    assert.equal(store.listClusters()[0].state, 'quarantined');
    for (let i = 0; i < 2; i++) {
      store.recordJobOutcome({
        jobId: `j_pass_${i}`,
        suiteOrSpec: 'poc-framework/tests/poc-verify.spec.ts',
        cases: [
          {
            caseId: 'c1',
            title: '状态机演练用例',
            file: 'poc-framework/tests/poc-verify.spec.ts',
            status: 'passed',
            verdict: 'PASS',
            durationMs: 100,
            retries: 0,
            noApi: false,
            warnFallback: false,
            annotations: [],
            attachments: [],
          },
        ],
      });
    }
    assert.equal(store.listClusters()[0].state, 'recovered');
    assert.equal(store.markResolved(store.listClusters()[0].fingerprint), true);
    assert.equal(store.listClusters()[0].state, 'resolved');
    await srv.shutdown();
  });

  await runTest('eval-harness (P1-#5): 独立 8 类故障注入护栏评测集（要求 8/8 = 100% 检出）', () => {
    const scorecard = runGuardrailEvalScorecard(REPO_ROOT);
    assert.equal(scorecard.total, 8);
    assert.equal(scorecard.detected, 8, `护栏评测集未满检出：${JSON.stringify(scorecard.cases.filter((c) => !c.detected))}`);
    assert.equal(scorecard.score, 1);
    assert.equal(scorecard.passed, true);
  });

  await runTest('security: mcp-server/ 与 qa-graph/ 全目录高危凭据与内部业务标识脱敏红线扫描', () => {
    const SKIP_DIRS = new Set(['node_modules', '.mcp-runtime', '.git', '.auth', 'reports', 'evidence']);
    const walk = (dir: string): string[] => {
      if (!fs.existsSync(dir)) return [];
      const out: string[] = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walk(full));
        else out.push(full);
      }
      return out;
    };

    const files = [...walk(MCP_ROOT), ...walk(path.join(REPO_ROOT, 'qa-graph'))];
    const forbidden = [
      {
        label: '内网私有 IP',
        re: /\b(?:10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)\b/,
      },
      { label: '本机绝对用户目录', re: /C:\\Users\\|\/home\/[a-z0-9._-]+\//i },
      {
        label: '未泛化内部业务标识',
        re: new RegExp(
          ['ne' + 'xp', 'build' + 'item', 'resource/' + 'item', 'mat' + 'Warehouse', 'mat' + 'Department', 'zhlx-' + 'ui', 'zhlx-' + 'llm', '推送B' + 'IP'].join('|'),
          'i',
        ),
      },
    ];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      for (const rule of forbidden) {
        assert.equal(rule.re.test(text), false, `敏感内容命中 [${rule.label}]: ${path.relative(REPO_ROOT, f)}`);
      }
    }
  });

  console.log(`\n全部通过：${passed}/${passed}`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
