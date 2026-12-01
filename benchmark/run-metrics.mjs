#!/usr/bin/env node
/**
 * 零外部依赖并发基准测试脚本（Node 22+）。
 * 测量只读探针/列表/详情、幂等提交与异步开通端到端耗时，区分逻辑请求与 HTTP 尝试，
 * 并尝试读取 /api/res/ops/metrics 记录压测前后服务端内存（RSS / HeapUsed）增量。
 *
 * 注：本脚本输出的指标仅代表受限小样本下的观测基线，不能直接外推为长时稳态容量或生产 SLA 结论。
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';

function printHelp() {
  console.log(`用法:
  node benchmark/run-metrics.mjs [options]

选项:
  --base-url <url>             API 基址（默认 http://127.0.0.1:18080/api）
  --username <user>            主测账号用户名（如 a_emp1）
  --password <pass>            主测账号密码
  --token <jwt>                直接使用主测账号 JWT（跳过登录验证码）
  --approver-username <user>   审批账号用户名（如 a_mgr，用于异步开通端到端场景）
  --approver-password <pass>   审批账号密码
  --approver-token <jwt>       直接使用审批账号 JWT
  --admin-username <user>      管理员/审计员用户名（读取 /res/ops/metrics，默认尝试主账号）
  --admin-password <pass>      管理员/审计员密码
  --admin-token <jwt>          直接使用管理员/审计员 JWT
  --concurrency <list>         并发档位列表，逗号分隔（默认 1,5,10）
  --requests <n>               每档并发的逻辑请求总数（默认 30）
  --warmup <n>                 预热请求数（默认 5）
  --provision-samples <n>      异步开通端到端采样条数（默认 3，设为 0 跳过）
  --provision-timeout-ms <ms>  单张工单等待开通超时毫秒（默认 30000）
  --redis-host <host>          Redis 主机（登录自动读取验证码，默认 QY_REDIS_HOST 或 127.0.0.1）
  --redis-port <port>          Redis 端口（默认 QY_REDIS_PORT 或 16379）
  --redis-password <pass>      Redis 密码（默认 QY_REDIS_PASSWORD）
  --redis-db <db>              Redis DB（默认 0）
  --captcha-id <id>            手动传入验证码 ID（与 --verify-code 配合）
  --verify-code <code>         手动传入验证码答案
  --output <path>              输出 JSON 报告路径
  -h, --help                   显示帮助
`);
}

function parseCliArgs() {
  const { values } = parseArgs({
    options: {
      'base-url': { type: 'string', default: 'http://127.0.0.1:18080/api' },
      username: { type: 'string' },
      password: { type: 'string' },
      token: { type: 'string' },
      'approver-username': { type: 'string' },
      'approver-password': { type: 'string' },
      'approver-token': { type: 'string' },
      'admin-username': { type: 'string' },
      'admin-password': { type: 'string' },
      'admin-token': { type: 'string' },
      concurrency: { type: 'string', default: '1,5,10' },
      requests: { type: 'string', default: '30' },
      warmup: { type: 'string', default: '5' },
      'provision-samples': { type: 'string', default: '3' },
      'provision-timeout-ms': { type: 'string', default: '30000' },
      'redis-host': { type: 'string', default: process.env.QY_REDIS_HOST || '127.0.0.1' },
      'redis-port': { type: 'string', default: process.env.QY_REDIS_PORT || '16379' },
      'redis-password': { type: 'string', default: process.env.QY_REDIS_PASSWORD || '' },
      'redis-db': { type: 'string', default: '0' },
      'captcha-id': { type: 'string' },
      'verify-code': { type: 'string' },
      output: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const concurrencies = values.concurrency
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (concurrencies.length === 0) {
    throw new Error(`非法的 --concurrency 参数：${values.concurrency}`);
  }

  const requests = Number.parseInt(values.requests, 10);
  const warmup = Number.parseInt(values.warmup, 10);
  const provisionSamples = Number.parseInt(values['provision-samples'], 10);
  const provisionTimeoutMs = Number.parseInt(values['provision-timeout-ms'], 10);
  const redisPort = Number.parseInt(values['redis-port'], 10);
  const redisDb = Number.parseInt(values['redis-db'], 10);

  if (!Number.isInteger(requests) || requests <= 0) throw new Error('--requests 必须是正整数');
  if (!Number.isInteger(warmup) || warmup < 0) throw new Error('--warmup 必须是非负整数');
  if (!Number.isInteger(provisionSamples) || provisionSamples < 0) throw new Error('--provision-samples 必须是非负整数');

  return {
    baseUrl: values['base-url'].replace(/\/+$/, ''),
    username: values.username,
    password: values.password,
    token: values.token,
    approverUsername: values['approver-username'],
    approverPassword: values['approver-password'],
    approverToken: values['approver-token'],
    adminUsername: values['admin-username'],
    adminPassword: values['admin-password'],
    adminToken: values['admin-token'],
    concurrencies,
    requests,
    warmup,
    provisionSamples,
    provisionTimeoutMs,
    redis: {
      host: values['redis-host'],
      port: redisPort,
      password: values['redis-password'],
      db: redisDb,
    },
    captchaId: values['captcha-id'],
    verifyCode: values['verify-code'],
    output: values.output,
  };
}

/** 零依赖 RESP2 客户端：仅用于从 Redis 读取登录图片验证码答案 */
function encodeRespCommand(args) {
  const parts = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    parts.push(`$${Buffer.byteLength(str)}\r\n${str}\r\n`);
  }
  return parts.join('');
}

function parseRespReply(buffer) {
  const text = buffer.toString('utf8');
  const lines = text.split('\r\n');
  const results = [];
  let i = 0;
  while (i < lines.length - 1) {
    const line = lines[i];
    if (line.startsWith('+')) {
      results.push({ ok: true, value: line.slice(1) });
      i += 1;
    } else if (line.startsWith('-')) {
      results.push({ ok: false, error: line.slice(1) });
      i += 1;
    } else if (line.startsWith('$')) {
      const len = Number.parseInt(line.slice(1), 10);
      if (len === -1) {
        results.push({ ok: true, value: null });
        i += 1;
      } else {
        results.push({ ok: true, value: lines[i + 1] ?? '' });
        i += 2;
      }
    } else if (line.startsWith(':')) {
      results.push({ ok: true, value: Number.parseInt(line.slice(1), 10) });
      i += 1;
    } else {
      break;
    }
  }
  return results;
}

async function redisGetKey(redisCfg, key) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: redisCfg.host, port: redisCfg.port });
    const chunks = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连接 Redis ${redisCfg.host}:${redisCfg.port} 超时`));
    }, 3000);

    const commands = [];
    if (redisCfg.password) commands.push(['AUTH', redisCfg.password]);
    if (redisCfg.db && redisCfg.db !== 0) commands.push(['SELECT', String(redisCfg.db)]);
    commands.push(['GET', key]);

    socket.on('connect', () => {
      socket.write(commands.map(encodeRespCommand).join(''));
    });

    socket.on('data', (chunk) => {
      chunks.push(chunk);
      const parsed = parseRespReply(Buffer.concat(chunks));
      if (parsed.length >= commands.length) {
        clearTimeout(timer);
        socket.end();
        const errReply = parsed.find((r) => !r.ok);
        if (errReply) {
          reject(new Error(`Redis 错误：${errReply.error}`));
        } else {
          resolve(parsed[parsed.length - 1].value);
        }
      }
    });

    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function httpRequest(baseUrl, method, apiPath, { token, body, timeoutMs = 15000 } = {}) {
  const started = performance.now();
  let response;
  let text = '';
  let networkError = null;
  try {
    response = await fetch(`${baseUrl}${apiPath}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (err) {
    networkError = err;
  }
  const durationMs = performance.now() - started;

  if (networkError) {
    return {
      httpStatus: 0,
      bizCode: 0,
      ok: false,
      rateLimited: false,
      durationMs,
      data: null,
      error: networkError.name === 'TimeoutError' ? 'TIMEOUT' : (networkError.message || 'NETWORK_ERROR'),
    };
  }

  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  const bizCode = json && typeof json.code === 'number' ? json.code : response.status;
  const ok = response.status >= 200 && response.status < 300 && (json === null || typeof json.code !== 'number' || json.code === 200);
  return {
    httpStatus: response.status,
    bizCode,
    ok,
    rateLimited: response.status === 429,
    durationMs,
    data: json && 'data' in json ? json.data : json,
    error: ok ? null : (json?.message ? String(json.message) : `HTTP_${response.status}`),
  };
}

async function resolveAuthToken(cfg, roleLabel, explicitToken, username, password) {
  if (explicitToken) return explicitToken;
  if (!username || !password) return null;

  let captchaId = cfg.captchaId;
  let verifyCode = cfg.verifyCode;
  if (!captchaId || !verifyCode) {
    const cap = await httpRequest(cfg.baseUrl, 'GET', '/auth/captcha/img');
    if (!cap.ok || !cap.data?.id) {
      throw new Error(`[${roleLabel}] 获取图形验证码失败：${cap.error}`);
    }
    captchaId = cap.data.id;
    verifyCode = await redisGetKey(cfg.redis, `captcha:img:${captchaId}`);
    if (!verifyCode) {
      throw new Error(`[${roleLabel}] 无法从 Redis 读取 captcha:img:${captchaId}，请改用 --token 或 --captcha-id/--verify-code`);
    }
  }

  const login = await httpRequest(cfg.baseUrl, 'POST', '/auth/login', {
    body: { username, password, captchaId, verifyCode },
  });
  if (!login.ok || !login.data?.token) {
    throw new Error(`[${roleLabel}] 登录失败（${username}）：${login.error} (code=${login.bizCode})`);
  }
  return login.data.token;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarizeLatencies(samples, wallMs, logicalCount, httpAttempts) {
  const durations = samples.map((s) => s.durationMs).sort((a, b) => a - b);
  const okCount = samples.filter((s) => s.ok).length;
  const rateLimitedCount = samples.filter((s) => s.rateLimited).length;
  const failedCount = samples.length - okCount;
  const sum = durations.reduce((acc, v) => acc + v, 0);
  const rps = wallMs > 0 ? (logicalCount / (wallMs / 1000)) : 0;

  return {
    logicalRequests: logicalCount,
    httpAttempts,
    successCount: okCount,
    failedCount,
    rateLimitedCount,
    successRate: logicalCount > 0 ? Number(((okCount / logicalCount) * 100).toFixed(2)) : 0,
    wallMs: Number(wallMs.toFixed(2)),
    rps: Number(rps.toFixed(2)),
    latencyMs: {
      min: Number((durations[0] ?? 0).toFixed(2)),
      mean: Number((durations.length ? sum / durations.length : 0).toFixed(2)),
      p50: Number(percentile(durations, 50).toFixed(2)),
      p95: Number(percentile(durations, 95).toFixed(2)),
      p99: Number(percentile(durations, 99).toFixed(2)),
      max: Number((durations[durations.length - 1] ?? 0).toFixed(2)),
    },
  };
}

async function runConcurrentPool(total, concurrency, fn) {
  let cursor = 0;
  const results = new Array(total);
  const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= total) break;
      results[idx] = await fn(idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function benchmarkEndpoint(name, cfg, concurrency, fn) {
  if (cfg.warmup > 0) {
    await runConcurrentPool(cfg.warmup, Math.min(concurrency, cfg.warmup), fn);
  }
  const t0 = performance.now();
  const samples = await runConcurrentPool(cfg.requests, concurrency, fn);
  const wallMs = performance.now() - t0;
  const httpAttempts = samples.reduce((acc, s) => acc + (s.attempts ?? 1), 0);
  return {
    scenario: name,
    concurrency,
    ...summarizeLatencies(samples, wallMs, cfg.requests, httpAttempts),
  };
}

async function benchmarkIdempotentSubmit(cfg, token, concurrency) {
  const sharedKey = randomUUID();
  const payload = {
    clientRequestId: sharedKey,
    spec: 'small',
    osImage: 'debian-12',
    durationDays: 7,
    purpose: `基准压测幂等提交 concurrency=${concurrency}`,
  };
  const t0 = performance.now();
  const samples = await runConcurrentPool(cfg.requests, concurrency, async () => {
    const res = await httpRequest(cfg.baseUrl, 'POST', '/res/tickets', { token, body: payload });
    return {
      ...res,
      attempts: 1,
      ticketId: res.data?.ticket?.id ?? null,
      replayed: res.data?.replayed ?? null,
    };
  });
  const wallMs = performance.now() - t0;
  const distinctTicketIds = [...new Set(samples.map((s) => s.ticketId).filter((v) => v !== null))];
  const replayedCount = samples.filter((s) => s.replayed === true).length;
  const createdCount = samples.filter((s) => s.replayed === false).length;

  return {
    scenario: 'idempotent_submit',
    concurrency,
    ...summarizeLatencies(samples, wallMs, cfg.requests, cfg.requests),
    idempotency: {
      distinctTicketIds,
      createdCount,
      replayedCount,
      consistentSingleTicket: distinctTicketIds.length <= 1,
    },
  };
}

async function benchmarkAsyncProvisionE2E(cfg, applicantToken, approverToken) {
  if (!approverToken || cfg.provisionSamples <= 0) {
    return { skipped: true, reason: !approverToken ? '未提供审批人凭据（--approver-token / --approver-username）' : 'provision-samples=0' };
  }

  const samples = [];
  let totalHttpAttempts = 0;
  const t0 = performance.now();

  for (let i = 0; i < cfg.provisionSamples; i++) {
    const flowStart = performance.now();
    const submitRes = await httpRequest(cfg.baseUrl, 'POST', '/res/tickets', {
      token: applicantToken,
      body: {
        clientRequestId: randomUUID(),
        spec: 'small',
        osImage: 'debian-12',
        durationDays: 7,
        purpose: `基准异步开通端到端样本 #${i + 1}`,
      },
    });
    totalHttpAttempts += 1;

    const ticket = submitRes.data?.ticket;
    if (!submitRes.ok || !ticket?.id) {
      samples.push({
        ok: false,
        rateLimited: submitRes.rateLimited,
        durationMs: performance.now() - flowStart,
        stage: 'submit',
        error: submitRes.error,
      });
      continue;
    }

    const approveRes = await httpRequest(cfg.baseUrl, 'POST', `/res/tickets/${ticket.id}/approve`, {
      token: approverToken,
      body: { version: ticket.version, comment: 'benchmark auto approve' },
    });
    totalHttpAttempts += 1;
    if (!approveRes.ok) {
      samples.push({
        ok: false,
        rateLimited: approveRes.rateLimited,
        durationMs: performance.now() - flowStart,
        stage: 'approve',
        error: approveRes.error,
      });
      continue;
    }

    let terminal = null;
    let polls = 0;
    const pollDeadline = Date.now() + cfg.provisionTimeoutMs;
    while (Date.now() < pollDeadline) {
      polls += 1;
      totalHttpAttempts += 1;
      const detail = await httpRequest(cfg.baseUrl, 'GET', `/res/tickets/${ticket.id}`, { token: applicantToken });
      const status = detail.data?.ticket?.status;
      if (status === 'PROVISIONED' || status === 'PROVISION_FAILED') {
        terminal = status;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    samples.push({
      ok: terminal === 'PROVISIONED',
      rateLimited: false,
      durationMs: performance.now() - flowStart,
      submitMs: Number(submitRes.durationMs.toFixed(2)),
      approveMs: Number(approveRes.durationMs.toFixed(2)),
      terminalStatus: terminal || 'TIMEOUT',
      pollAttempts: polls,
    });
  }

  const wallMs = performance.now() - t0;
  return {
    skipped: false,
    ...summarizeLatencies(samples, wallMs, cfg.provisionSamples, totalHttpAttempts),
    details: samples,
  };
}

async function fetchOpsMetrics(baseUrl, token) {
  if (!token) return { available: false, reason: '未提供管理员凭据' };
  const res = await httpRequest(baseUrl, 'GET', '/res/ops/metrics', { token });
  if (!res.ok) {
    return { available: false, httpStatus: res.httpStatus, bizCode: res.bizCode, reason: res.error };
  }
  return { available: true, payload: res.data };
}

function extractMemory(metricsSnap) {
  if (!metricsSnap?.available || !metricsSnap.payload) return null;
  const p = metricsSnap.payload;
  const mem = p.api?.process ?? p.process?.memoryBytes ?? p.memory ?? p.process ?? p;
  const rss = typeof mem.rssBytes === 'number'
    ? mem.rssBytes
    : (typeof mem.rss === 'number' ? mem.rss : (typeof p.rssBytes === 'number' ? p.rssBytes : null));
  const heapUsed = typeof mem.heapUsedBytes === 'number'
    ? mem.heapUsedBytes
    : (typeof mem.heapUsed === 'number' ? mem.heapUsed : (typeof p.heapUsedBytes === 'number' ? p.heapUsedBytes : null));
  return { rss, heapUsed };
}

async function main() {
  const cfg = parseCliArgs();
  const primaryToken = await resolveAuthToken(cfg, 'primary', cfg.token, cfg.username, cfg.password);
  const approverToken = await resolveAuthToken(
    cfg,
    'approver',
    cfg.approverToken,
    cfg.approverUsername,
    cfg.approverPassword,
  );
  const adminToken = (await resolveAuthToken(cfg, 'admin', cfg.adminToken, cfg.adminUsername, cfg.adminPassword)) || primaryToken;

  const metricsBefore = await fetchOpsMetrics(cfg.baseUrl, adminToken);
  const results = [];

  // 先探测一张已存在工单用于只读详情测试；若无则创建一张
  let sampleTicketId = null;
  if (primaryToken) {
    const mine = await httpRequest(cfg.baseUrl, 'GET', '/res/tickets/mine?page=1&pageSize=1', { token: primaryToken });
    sampleTicketId = mine.data?.items?.[0]?.id ?? null;
  }

  for (const concurrency of cfg.concurrencies) {
    results.push(
      await benchmarkEndpoint('probe_healthz', cfg, concurrency, () =>
        httpRequest(cfg.baseUrl, 'GET', '/healthz'),
      ),
    );
    results.push(
      await benchmarkEndpoint('probe_readyz', cfg, concurrency, () =>
        httpRequest(cfg.baseUrl, 'GET', '/readyz'),
      ),
    );

    if (primaryToken) {
      results.push(
        await benchmarkEndpoint('ticket_meta', cfg, concurrency, () =>
          httpRequest(cfg.baseUrl, 'GET', '/res/tickets/meta', { token: primaryToken }),
        ),
      );
      results.push(
        await benchmarkEndpoint('ticket_mine_list', cfg, concurrency, () =>
          httpRequest(cfg.baseUrl, 'GET', '/res/tickets/mine?page=1&pageSize=10', { token: primaryToken }),
        ),
      );

      const idem = await benchmarkIdempotentSubmit(cfg, primaryToken, concurrency);
      results.push(idem);
      if (!sampleTicketId && idem.idempotency.distinctTicketIds.length > 0) {
        sampleTicketId = idem.idempotency.distinctTicketIds[0];
      }

      if (sampleTicketId) {
        results.push(
          await benchmarkEndpoint('ticket_detail', cfg, concurrency, () =>
            httpRequest(cfg.baseUrl, 'GET', `/res/tickets/${sampleTicketId}`, { token: primaryToken }),
          ),
        );
      }
    }
  }

  const asyncProvision = primaryToken
    ? await benchmarkAsyncProvisionE2E(cfg, primaryToken, approverToken)
    : { skipped: true, reason: '未提供主测账号凭据' };

  const metricsAfter = await fetchOpsMetrics(cfg.baseUrl, adminToken);
  const memBefore = extractMemory(metricsBefore);
  const memAfter = extractMemory(metricsAfter);
  const memoryDelta = memBefore && memAfter && memBefore.rss !== null && memAfter.rss !== null
    ? {
        before: memBefore,
        after: memAfter,
        rssDeltaBytes: memAfter.rss - memBefore.rss,
        heapUsedDeltaBytes: memAfter.heapUsed !== null && memBefore.heapUsed !== null ? memAfter.heapUsed - memBefore.heapUsed : null,
      }
    : null;

  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: cfg.baseUrl,
    config: {
      concurrencies: cfg.concurrencies,
      requestsPerScenario: cfg.requests,
      warmup: cfg.warmup,
      provisionSamples: cfg.provisionSamples,
      authenticated: Boolean(primaryToken),
    },
    sampleDisclaimer: '受限小样本观测结果（并发档位 1/5/10），仅反映当前环境基准响应分布与内存变化，不可包装或外推为稳态长时容量或生产 SLA 结论。',
    scenarios: results,
    asyncProvisionE2E: asyncProvision,
    serverOpsMetrics: {
      before: metricsBefore,
      after: metricsAfter,
      memoryDelta,
    },
  };

  console.log('\n=== 基准测试结果摘要（区分逻辑请求与 HTTP 尝试）===');
  for (const row of results) {
    console.log(
      `[c=${row.concurrency}] ${row.scenario.padEnd(20)} logical=${row.logicalRequests} http=${row.httpAttempts} ` +
      `ok=${row.successRate}% 429=${row.rateLimitedCount} fail=${row.failedCount} ` +
      `rps=${row.rps} p50=${row.latencyMs.p50}ms p95=${row.latencyMs.p95}ms p99=${row.latencyMs.p99}ms`,
    );
  }
  if (!asyncProvision.skipped) {
    console.log(
      `[async_e2e] logical=${asyncProvision.logicalRequests} httpAttempts=${asyncProvision.httpAttempts} ` +
      `ok=${asyncProvision.successRate}% p50=${asyncProvision.latencyMs.p50}ms p95=${asyncProvision.latencyMs.p95}ms`,
    );
  } else {
    console.log(`[async_e2e] 已跳过：${asyncProvision.reason}`);
  }
  if (memoryDelta) {
    console.log(
      `[ops/metrics] rssDelta=${memoryDelta.rssDeltaBytes} bytes, heapUsedDelta=${memoryDelta.heapUsedDeltaBytes} bytes`,
    );
  } else {
    console.log(`[ops/metrics] 未获取完整内存增量（before=${metricsBefore.available ? 'ok' : metricsBefore.reason}）`);
  }
  console.log(`\n[声明] ${report.sampleDisclaimer}\n`);

  if (cfg.output) {
    const outPath = path.resolve(cfg.output);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`已写入完整报告：${outPath}`);
  }
}

main().catch((err) => {
  console.error(`[benchmark] 执行失败：${err.message}`);
  process.exit(1);
});
