#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Day 1 零依赖内网模型能力压测脚本（兼容 Python 3.6+，仅使用标准库）
验证项:
  1. /v1/models 连通性与基础对话（含 reasoning_content 检测）
  2. 连续 N 轮 Playwright 风格 Tool Calling 稳定性（测 AWQ-4bit JSON/解析器）
  3. 多模态页面截图理解与简易 bbox 坐标格式（需传入 --image）
  4. 大表格无障碍树（YAML）长上下文精准定位 ref（防 4-bit 幻觉/爆显存）

示例:
  python3 llm_day1_probe.py \
    --base-url http://10.x.x.x:8000/v1 \
    --api-key local-dummy-key \
    --model Qwen4-35B-A3B-AWQ \
    --image ./sample_page.png \
    --rounds 10
"""

import argparse
import base64
import json
import mimetypes
import os
import ssl
import sys
import time
import urllib.error
import urllib.request


PLAYWRIGHT_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "browser_navigate",
            "description": "导航浏览器到指定 URL",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "目标完整 URL"}
                },
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_click",
            "description": "点击无障碍树快照中的指定元素",
            "parameters": {
                "type": "object",
                "properties": {
                    "ref": {"type": "string", "description": "元素引用 ID，例如 e12"},
                    "element": {"type": "string", "description": "元素可读名称"},
                },
                "required": ["ref", "element"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_fill",
            "description": "向输入框填入文本",
            "parameters": {
                "type": "object",
                "properties": {
                    "ref": {"type": "string", "description": "输入框元素引用 ID"},
                    "value": {"type": "string", "description": "要输入的文本内容"},
                },
                "required": ["ref", "value"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_select",
            "description": "在下拉框中选择指定选项",
            "parameters": {
                "type": "object",
                "properties": {
                    "ref": {"type": "string", "description": "下拉框引用 ID"},
                    "option": {"type": "string", "description": "选项文案"},
                },
                "required": ["ref", "option"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_snapshot",
            "description": "获取当前页面最新无障碍树快照",
            "parameters": {
                "type": "object",
                "properties": {},
            },
        },
    },
]

TOOL_CASES = [
    (
        "打开系统订单列表页 http://erp.internal/orders",
        "browser_navigate",
        {"url": "http://erp.internal/orders"},
    ),
    (
        "页面快照:\n- textbox '订单编号' [ref=e11]\n- button '查询' [ref=e12]\n请在订单编号输入框填入 ORD-20261206-001",
        "browser_fill",
        {"ref": "e11", "value": "ORD-20261206-001"},
    ),
    (
        "页面快照:\n- textbox '订单编号' [ref=e11]\n- button '查询' [ref=e12]\n- button '重置' [ref=e13]\n请点击查询按钮",
        "browser_click",
        {"ref": "e12"},
    ),
    (
        "页面快照:\n- combobox '订单状态' [ref=e21]\n请将订单状态下拉框选为 待审核",
        "browser_select",
        {"ref": "e21", "option": "待审核"},
    ),
    (
        "页面已提交跳转，请先获取当前页面最新快照",
        "browser_snapshot",
        {},
    ),
    (
        "页面快照:\n- row 'ORD-001 张三':\n  - button '详情' [ref=e31]\n  - button '删除' [ref=e32]\n- row 'ORD-002 李四':\n  - button '详情' [ref=e33]\n  - button '删除' [ref=e34]\n请点击 ORD-002 李四 这一行的详情按钮，不要误点删除",
        "browser_click",
        {"ref": "e33"},
    ),
    (
        "页面快照:\n- textbox '驳回原因' [ref=e41]\n- button '确认驳回' [ref=e42]\n在驳回原因输入框填入 金额与合同不一致",
        "browser_fill",
        {"ref": "e41", "value": "金额与合同不一致"},
    ),
    (
        "页面快照:\n- dialog '二次确认':\n  - button '取消' [ref=e51]\n  - button '确定' [ref=e52]\n请点击弹窗中的确定按钮",
        "browser_click",
        {"ref": "e52"},
    ),
    (
        "跳转到审批中心 http://erp.internal/approvals/pending",
        "browser_navigate",
        {"url": "http://erp.internal/approvals/pending"},
    ),
    (
        "页面快照:\n- combobox '每页条数' [ref=e61]\n将每页条数切换为 50条/页",
        "browser_select",
        {"ref": "e61", "option": "50条/页"},
    ),
]


def http_json(url, api_key, payload=None, timeout=120, insecure=False):
    headers = {
        "Content-Type": "application/json",
        "Authorization": "Bearer {}".format(api_key),
    }
    data = None
    method = "GET"
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        method = "POST"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    ctx = None
    if insecure and url.lower().startswith("https://"):
        ctx = ssl._create_unverified_context()
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            elapsed = round(time.time() - t0, 3)
            return resp.getcode(), json.loads(raw), elapsed, None
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        elapsed = round(time.time() - t0, 3)
        return e.code, None, elapsed, "HTTP {}: {}".format(e.code, raw[:500])
    except Exception as e:
        elapsed = round(time.time() - t0, 3)
        return 0, None, elapsed, str(e)


def chat_completion(args, model, messages, tools=None, tool_choice=None, max_tokens=512, temperature=0.0):
    url = args.base_url.rstrip("/") + "/chat/completions"
    payload = {
        "model": model,
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": temperature,
    }
    if tools is not None:
        payload["tools"] = tools
    if tool_choice is not None:
        payload["tool_choice"] = tool_choice
    if args.disable_thinking:
        payload["chat_template_kwargs"] = {"enable_thinking": False}
    return http_json(url, args.api_key, payload=payload, timeout=args.timeout, insecure=args.insecure)


def strip_code_fence(text):
    if not text:
        return ""
    s = text.strip()
    if s.startswith("```"):
        lines = s.splitlines()
        if len(lines) >= 2:
            lines = lines[1:]
            if lines and lines[-1].strip() == "```":
                lines = lines[:-1]
            s = "\n".join(lines).strip()
    return s


def percentile(values, p):
    if not values:
        return 0.0
    s = sorted(values)
    idx = int(round((len(s) - 1) * p))
    return round(s[max(0, min(idx, len(s) - 1))], 3)


def probe_models_and_basic(args):
    print("\n[Probe 1] 检查 /v1/models 与基础对话...")
    url = args.base_url.rstrip("/") + "/models"
    code, body, elapsed, err = http_json(url, args.api_key, timeout=args.timeout, insecure=args.insecure)
    models = []
    if body and isinstance(body.get("data"), list):
        models = [m.get("id") for m in body["data"] if isinstance(m, dict) and m.get("id")]
    if err:
        print("  /v1/models 警告: {}".format(err))
    else:
        print("  /v1/models 成功 ({}s), 可用模型: {}".format(elapsed, models))

    model = args.model or (models[0] if models else "")
    if not model:
        print("  [FAIL] 未指定 --model 且无法从 /v1/models 自动获取模型名。")
        return None, {"ok": False, "error": err or "no model id", "models": models}

    print("  使用模型: {}".format(model))
    c_code, c_body, c_elapsed, c_err = chat_completion(
        args,
        model,
        messages=[{"role": "user", "content": "请只回复 JSON: {\"status\": \"ok\"}"}],
        max_tokens=128,
    )
    if c_err or not c_body:
        print("  [FAIL] 基础对话失败 ({}s): {}".format(c_elapsed, c_err))
        return model, {"ok": False, "model": model, "models": models, "error": c_err, "latency_s": c_elapsed}

    msg = c_body["choices"][0]["message"]
    has_reasoning = bool(msg.get("reasoning_content"))
    content = msg.get("content") or ""
    usage = c_body.get("usage") or {}
    print("  [PASS] 基础对话成功 ({}s) | reasoning_content={} | usage={}".format(
        c_elapsed, has_reasoning, usage
    ))
    print("  返回片段: {}".format(content.strip()[:120]))
    return model, {
        "ok": True,
        "model": model,
        "models": models,
        "latency_s": c_elapsed,
        "has_reasoning_content": has_reasoning,
        "usage": usage,
        "sample": content.strip()[:200],
    }


def probe_tool_calling(args, model):
    rounds = max(1, args.rounds)
    print("\n[Probe 2] 连续 {} 轮 Tool Calling 稳定性测试...".format(rounds))
    sys_prompt = (
        "你是 Web 自动化测试执行代理。每次必须通过调用最合适的工具完成用户指令，"
        "不要直接用纯文本解释。"
    )
    native_hits = 0
    json_ok = 0
    exact_ok = 0
    latencies = []
    details = []

    for i in range(rounds):
        prompt, exp_tool, exp_args = TOOL_CASES[i % len(TOOL_CASES)]
        code, body, elapsed, err = chat_completion(
            args,
            model,
            messages=[
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": prompt},
            ],
            tools=PLAYWRIGHT_TOOLS,
            tool_choice="auto",
            max_tokens=512,
        )
        latencies.append(elapsed)
        item = {"round": i + 1, "expected_tool": exp_tool, "latency_s": elapsed}
        if err or not body:
            item["status"] = "http_error"
            item["error"] = err
            print("  第 {:2d} 轮: [ERR ] ({}s) {}".format(i + 1, elapsed, err))
            details.append(item)
            continue

        msg = body["choices"][0]["message"]
        tcalls = msg.get("tool_calls") or []
        if not tcalls:
            item["status"] = "no_tool_call"
            item["content_preview"] = (msg.get("content") or "")[:160]
            print("  第 {:2d} 轮: [TEXT] ({}s) 未返回 tool_calls（检查服务端 --enable-auto-tool-choice / parser）".format(
                i + 1, elapsed
            ))
            details.append(item)
            continue

        native_hits += 1
        fn = tcalls[0].get("function") or {}
        got_tool = fn.get("name")
        raw_args = fn.get("arguments", "{}")
        item["got_tool"] = got_tool
        try:
            parsed = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
            if not isinstance(parsed, dict):
                raise ValueError("arguments is not JSON object")
            json_ok += 1
        except Exception as je:
            item["status"] = "bad_json"
            item["raw_args"] = str(raw_args)[:200]
            item["error"] = str(je)
            print("  第 {:2d} 轮: [JSON] ({}s) 工具={} 参数 JSON 解析失败: {}".format(
                i + 1, elapsed, got_tool, je
            ))
            details.append(item)
            continue

        item["got_args"] = parsed
        matched = (got_tool == exp_tool) and all(
            str(parsed.get(k, "")).strip() == str(v).strip() for k, v in exp_args.items()
        )
        if matched:
            exact_ok += 1
            item["status"] = "pass"
            print("  第 {:2d} 轮: [PASS] ({}s) {}({})".format(i + 1, elapsed, got_tool, parsed))
        else:
            item["status"] = "mismatch"
            item["expected_args"] = exp_args
            print("  第 {:2d} 轮: [DIFF] ({}s) 期望 {}({}) 实际 {}({})".format(
                i + 1, elapsed, exp_tool, exp_args, got_tool, parsed
            ))
        details.append(item)

    summary = {
        "rounds": rounds,
        "native_tool_call_rate": round(native_hits / float(rounds), 3),
        "json_valid_rate": round(json_ok / float(rounds), 3),
        "exact_match_rate": round(exact_ok / float(rounds), 3),
        "avg_latency_s": round(sum(latencies) / float(len(latencies)), 3) if latencies else 0.0,
        "p95_latency_s": percentile(latencies, 0.95),
        "details": details,
    }
    print("  汇总: 原生 tool_calls={}/{} | JSON 合法={}/{} | 精准命中={}/{} | 平均={}s P95={}s".format(
        native_hits, rounds, json_ok, rounds, exact_ok, rounds,
        summary["avg_latency_s"], summary["p95_latency_s"]
    ))
    return summary


def probe_multimodal(args, model):
    print("\n[Probe 3] 多模态页面截图理解测试...")
    if not args.image:
        print("  [SKIP] 未提供 --image 参数，跳过。建议传入一张真实 Web 业务页面截图复测。")
        return {"skipped": True}
    if not os.path.isfile(args.image):
        print("  [FAIL] 图片文件不存在: {}".format(args.image))
        return {"ok": False, "error": "file not found: " + args.image}

    mime, _ = mimetypes.guess_type(args.image)
    if not mime:
        mime = "image/png"
    with open(args.image, "rb") as f:
        raw_bytes = f.read()
    b64 = base64.b64encode(raw_bytes).decode("ascii")
    size_kb = round(len(raw_bytes) / 1024.0, 1)

    prompt = (
        "请分析这张 Web 系统截图，严格只输出合法 JSON（不要 markdown 代码块），字段如下:\n"
        "{\n"
        '  "page_title_or_module": "页面标题或所属模块",\n'
        '  "visible_buttons": ["可见的主要按钮文案，最多6个"],\n'
        '  "error_or_warning": "是否有报错/红字/告警，无则填 none",\n'
        '  "primary_button_box": {"label": "挑一个最明显的按钮", "box_2d": [ymin, xmin, ymax, xmax]}\n'
        "}\n"
        "其中 box_2d 使用 0~1000 归一化整数坐标。"
    )
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": "data:{};base64,{}".format(mime, b64)}},
                {"type": "text", "text": prompt},
            ],
        }
    ]
    code, body, elapsed, err = chat_completion(args, model, messages=messages, max_tokens=768)
    if err or not body:
        print("  [FAIL] 多模态请求失败 ({}s, {}KB): {}".format(elapsed, size_kb, err))
        return {"ok": False, "image_kb": size_kb, "latency_s": elapsed, "error": err}

    content = (body["choices"][0]["message"].get("content") or "").strip()
    usage = body.get("usage") or {}
    parsed = None
    json_valid = False
    box_valid = False
    try:
        parsed = json.loads(strip_code_fence(content))
        json_valid = isinstance(parsed, dict)
        pbox = (parsed.get("primary_button_box") or {}).get("box_2d")
        if (
            isinstance(pbox, list)
            and len(pbox) == 4
            and all(isinstance(v, (int, float)) and 0 <= v <= 1000 for v in pbox)
        ):
            box_valid = True
    except Exception:
        pass

    print("  [{}] 图片={}KB | 耗时={}s | JSON合法={} | bbox格式合法={} | usage={}".format(
        "PASS" if json_valid else "WARN", size_kb, elapsed, json_valid, box_valid, usage
    ))
    print("  识别结果（请人工对照原图核验准确性）:\n  {}".format(content[:400].replace("\n", "\n  ")))
    return {
        "ok": True,
        "image_kb": size_kb,
        "latency_s": elapsed,
        "json_valid": json_valid,
        "box_format_valid": box_valid,
        "usage": usage,
        "parsed": parsed,
        "raw": content[:1000],
    }


def build_synthetic_a11y_table(rows):
    lines = [
        "- document '企业订单管理平台':",
        "  - navigation '左侧菜单':",
        "    - link '工作台' [ref=e1]",
        "    - link '订单管理' [ref=e2]",
        "    - link '审批中心' [ref=e3]",
        "  - region '查询区':",
        "    - textbox '关键字' [ref=e10]",
        "    - button '查询' [ref=e11]",
        "    - button '新增订单' [ref=e12]",
        "  - table '订单列表':",
    ]
    target_idx = int(rows * 0.73)
    target_order = "ORD-2026-{:05d}".format(target_idx)
    target_ref = ""
    statuses = ["已完成", "草稿", "已驳回", "待发货"]
    ref_id = 100
    for i in range(1, rows + 1):
        order_no = "ORD-2026-{:05d}".format(i)
        status = "待终审" if i == target_idx else statuses[i % len(statuses)]
        customer = "华东重点客户_{:03d}有限公司".format(i)
        amount = "{:.2f}".format(1000.0 + i * 37.5)
        r_view = "e{}".format(ref_id)
        r_audit = "e{}".format(ref_id + 1)
        r_del = "e{}".format(ref_id + 2)
        ref_id += 3
        if i == target_idx:
            target_ref = r_audit
        lines.append("    - row '{} {} {} {}':".format(order_no, customer, amount, status))
        lines.append("      - button '查看' [ref={}]".format(r_view))
        lines.append("      - button '审核' [ref={}]".format(r_audit))
        lines.append("      - button '删除' [ref={}]".format(r_del))
    return "\n".join(lines), target_order, target_ref


def probe_long_context(args, model):
    row_list = [int(x.strip()) for x in args.a11y_rows.split(",") if x.strip()]
    print("\n[Probe 4] 大表格无障碍树长上下文定位测试 (行数={})...".format(row_list))
    results = []
    for rows in row_list:
        tree, target_order, target_ref = build_synthetic_a11y_table(rows)
        char_len = len(tree)
        prompt = (
            "以下是当前页面无障碍树快照，请精准找到订单号为 {order}（状态为 待终审）所在行的"
            "【审核】按钮，并调用 browser_click 点击它。\n\n{tree}"
        ).format(order=target_order, tree=tree)
        code, body, elapsed, err = chat_completion(
            args,
            model,
            messages=[
                {"role": "system", "content": "你是 Web 自动化代理，必须调用 browser_click，严格核对 ref 编号。"},
                {"role": "user", "content": prompt},
            ],
            tools=PLAYWRIGHT_TOOLS,
            tool_choice="auto",
            max_tokens=512,
        )
        rec = {
            "rows": rows,
            "chars": char_len,
            "target_order": target_order,
            "expected_ref": target_ref,
            "latency_s": elapsed,
        }
        if err or not body:
            rec["status"] = "error"
            rec["error"] = err
            print("  {} 行 (~{} chars): [ERR ] ({}s) {}".format(rows, char_len, elapsed, err))
            results.append(rec)
            continue

        usage = body.get("usage") or {}
        rec["usage"] = usage
        tcalls = body["choices"][0]["message"].get("tool_calls") or []
        got_ref = None
        got_tool = None
        if tcalls:
            fn = tcalls[0].get("function") or {}
            got_tool = fn.get("name")
            try:
                pargs = json.loads(fn.get("arguments", "{}"))
                got_ref = pargs.get("ref")
            except Exception:
                pass
        rec["got_tool"] = got_tool
        rec["got_ref"] = got_ref
        hit = (got_tool == "browser_click" and got_ref == target_ref)
        rec["status"] = "pass" if hit else "miss"
        print("  {} 行 (~{} chars, prompt_tokens={}): [{}] ({}s) 期望={} 实际={}({})".format(
            rows, char_len, usage.get("prompt_tokens", "?"),
            "PASS" if hit else "MISS", elapsed, target_ref, got_tool, got_ref
        ))
        results.append(rec)
    return results


def print_verdict(p1, p2, p3, p4):
    print("\n==================== Day 1 初评结论 ====================")
    if not p1.get("ok"):
        print("结论: [BLOCKED] 基础接口未通，请先排查 URL / API Key / 模型名 / 网络防火墙。")
        return
    tc_rate = p2.get("exact_match_rate", 0.0)
    native_rate = p2.get("native_tool_call_rate", 0.0)
    if native_rate == 0:
        print("结论: [CONFIG ISSUE] 服务端未返回原生 tool_calls！请让 AI 组检查 --enable-auto-tool-choice 与 --tool-call-parser。")
    elif tc_rate >= 0.9:
        print("Tool Calling: [GOOD] 精准命中率 {:.0%}，适合进入 Day 2 跑 OpenCode + Playwright。".format(tc_rate))
    elif tc_rate >= 0.7:
        print("Tool Calling: [WARN] 精准命中率 {:.0%}，建议 Day 2 重点对比 @playwright/cli 与 codegen+OpenCode 路线。".format(tc_rate))
    else:
        print("Tool Calling: [RISK] 精准命中率仅 {:.0%}，不建议做多轮自动探索，建议切 codegen 录制 + OpenCode 补断言。".format(tc_rate))

    if p3.get("skipped"):
        print("多模态: [SKIP] 尚未用真实页面截图验证。")
    elif p3.get("ok") and p3.get("json_valid"):
        print("多模态: [OK] 接口与 JSON 返回正常（务必人工核对文案与 bbox 是否准确）。")
    else:
        print("多模态: [WARN/FAIL] 多模态调用异常或未按 JSON 输出，C2/Midscene 风险高。")

    p4_pass = sum(1 for r in p4 if r.get("status") == "pass")
    print("长上下文表格定位: {}/{} 通过（若高行数报超长或 MISS，务必改用 @playwright/cli 减少上下文体积）。".format(
        p4_pass, len(p4)
    ))


def main():
    parser = argparse.ArgumentParser(description="Day 1 内网 Qwen4-35B 自动化测试能力探测脚本")
    parser.add_argument("--base-url", default=os.environ.get("LLM_BASE_URL", ""), help="OpenAI 兼容接口地址，如 http://<internal-llm-gateway>/v1")
    parser.add_argument("--api-key", default=os.environ.get("LLM_API_KEY", "local-dummy-key"), help="API Key（默认 local-dummy-key）")
    parser.add_argument("--model", default=os.environ.get("LLM_MODEL", ""), help="模型名（留空则尝试从 /v1/models 自动读取）")
    parser.add_argument("--image", default="", help="可选：真实 Web 系统截图路径 (png/jpg)")
    parser.add_argument("--rounds", type=int, default=10, help="Tool Calling 测试轮数（默认 10）")
    parser.add_argument("--a11y-rows", default="50,150", help="大表格行数梯度，逗号分隔（默认 50,150）")
    parser.add_argument("--disable-thinking", action="store_true", help="发送 chat_template_kwargs.enable_thinking=false（若推理引擎支持）")
    parser.add_argument("--timeout", type=int, default=120, help="单次请求超时秒数（默认 120）")
    parser.add_argument("--insecure", action="store_true", help="跳过 HTTPS 自签名证书校验（仅限内网自签场景）")
    parser.add_argument("--out", default="day1_llm_report.json", help="JSON 报告输出路径")
    args = parser.parse_args()

    if not args.base_url:
        parser.print_help()
        print("\n错误: 请通过 --base-url 或环境变量 LLM_BASE_URL 指定内网模型接口地址。")
        sys.exit(2)

    if args.insecure:
        print("[警告] 已启用 --insecure，将跳过 HTTPS 证书校验（仅用于内网自签名证书）。")

    model, p1 = probe_models_and_basic(args)
    p2 = {}
    p3 = {"skipped": True}
    p4 = []
    if p1.get("ok") and model:
        p2 = probe_tool_calling(args, model)
        p3 = probe_multimodal(args, model)
        p4 = probe_long_context(args, model)

    print_verdict(p1, p2, p3, p4)

    report = {
        "timestamp": time.strftime("%Y-%m-%d %H:%M:%S"),
        "base_url": args.base_url,
        "model": model,
        "disable_thinking": args.disable_thinking,
        "probe1_basic": p1,
        "probe2_tool_calling": p2,
        "probe3_multimodal": p3,
        "probe4_long_context": p4,
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print("\n>>> 详细报告已写入: {}（未包含 API Key；分享前请脱敏内网 IP/域名与业务截图内容）".format(args.out))


if __name__ == "__main__":
    main()
