#!/usr/bin/env node
/**
 * 资源工单平台薄客户端示例（仅使用 Node 22 内置模块，零外部 npm 依赖）。
 *
 * 子命令：
 *   login        交互/参数登录并获取 bearer 会话 token
 *   submit       携带幂等键 clientRequestId（UUID）提交工单
 *   detail       查询工单详情
 *   ops-summary  查询运维概览（ops-metrics 为同义别名，需管理员/审计员 token）
 *   demo-flow    串联提交 → 查询（可选审批与轮询 → 运维概览）的演示流程
 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

const DEFAULT_BASE_URL = 'http://127.0.0.1:7001/api';
const DEFAULT_TIMEOUT_MS = 10_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_SPECS = new Set(['small', 'medium', 'large']);
const VALID_OS_IMAGES = new Set(['ubuntu-24.04', 'debian-12', 'rocky-9']);
const trackedSecrets = new Set();

function trackSecret(value) {
  if (typeof value === 'string' && value.length >= 4) {
    trackedSecrets.add(value);
  }
  return value;
}

class CliError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'CliError';
    this.details = details;
  }
}

function maskSecret(secret) {
  if (!secret || typeof secret !== 'string') return '<none>';
  if (secret.length <= 8) return '****';
  return `****${secret.slice(-4)}`;
}

function redactSecrets(input, secrets = []) {
  let output = String(input ?? '');
  output = output.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***REDACTED***');
  output = output.replace(/"(password|token|authorization)"\s*:\s*"[^"]*"/gi, '"$1":"***REDACTED***"');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      output = output.split(secret).join('***REDACTED***');
    }
  }
  return output;
}

function normalizeBaseUrl(raw) {
  const value = (raw || process.env.RES_API_BASE || DEFAULT_BASE_URL).trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliError(`非法的 --base-url / RES_API_BASE：${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError(`仅支持 http/https 协议的接口地址：${parsed.protocol}`);
  }
  return value.replace(/\/+$/, '');
}

function parseTimeoutMs(raw) {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new CliError(`非法的 --timeout-ms：${raw}（应为正整数毫秒）`);
  }
  return ms;
}

function parsePositiveInt(raw, label) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new CliError(`非法的 ${label}：${raw}（应为正整数）`);
  }
  return num;
}

function resolveBearerToken(cliToken, envName = 'RES_API_TOKEN', required = true) {
  const token = trackSecret((cliToken ?? process.env[envName] ?? '').trim());
  if (required && !token) {
    throw new CliError(
      `缺少会话令牌：请传入 --token 或设置环境变量 ${envName}（注意：token 与登录口令严格分离，请勿传入明文密码）。`,
    );
  }
  return token;
}

async function promptText(question) {
  if (!process.stdin.isTTY) {
    throw new CliError('当前非交互终端，无法通过提示读取输入，请改用命令行参数或环境变量。');
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/**
 * 提示输入口令时尽量关闭标准输入回显（raw mode），不可用时退回普通提示。
 */
async function promptSecret(question) {
  if (!process.stdin.isTTY) {
    throw new CliError('当前非交互终端，缺少登录口令：请设置 RES_PASSWORD 环境变量或通过交互终端运行。');
  }
  const stdin = process.stdin;
  if (typeof stdin.setRawMode !== 'function') {
    return promptText(question);
  }

  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    const wasRaw = stdin.isRaw;
    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };
    const onData = (chunk) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          process.stderr.write('\n');
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          process.stderr.write('\n');
          cleanup();
          reject(new CliError('用户取消输入。'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function apiRequest({ baseUrl, method, path, body, token, timeoutMs = DEFAULT_TIMEOUT_MS, secrets = [] }) {
  const url = `${baseUrl}${path}`;
  const headers = {
    accept: 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  };

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? `请求超时（>${timeoutMs}ms）` : error?.message || '网络请求失败';
    throw new CliError(`调用 ${method} ${path} 失败：${redactSecrets(reason, secrets)}`, {
      method,
      path,
    });
  }

  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = null;
  }

  if (!response.ok || !json || json.code !== 200) {
    const bizCode = json?.code ?? response.status;
    const rawMsg = Array.isArray(json?.message)
      ? json.message.join('；')
      : json?.message || response.statusText || '未知错误';
    throw new CliError(`接口返回失败：${redactSecrets(rawMsg, secrets)}`, {
      method,
      path,
      httpStatus: response.status,
      code: bizCode,
    });
  }

  return json.data;
}

async function performLogin({
  baseUrl,
  username,
  password,
  captchaId,
  verifyCode,
  captchaOut,
  timeoutMs,
}) {
  const resolvedUser = (username || process.env.RES_USERNAME || (await promptText('用户名: '))).trim();
  if (!resolvedUser) {
    throw new CliError('用户名不能为空。');
  }

  const resolvedPassword = trackSecret(password ?? process.env.RES_PASSWORD ?? (await promptSecret('登录密码: ')));
  if (!resolvedPassword) {
    throw new CliError('登录密码不能为空，且严禁在脚本中使用硬编码默认口令。');
  }

  const secrets = [resolvedPassword];
  let finalCaptchaId = captchaId?.trim();
  let finalVerifyCode = verifyCode?.trim();

  if (!finalCaptchaId || !finalVerifyCode) {
    const captcha = await apiRequest({
      baseUrl,
      method: 'GET',
      path: '/auth/captcha/img',
      timeoutMs,
      secrets,
    });
    finalCaptchaId = captcha?.id;
    if (!finalCaptchaId) {
      throw new CliError('未能获取图片验证码标识（captchaId）。');
    }

    if (captchaOut && typeof captcha?.img === 'string') {
      const prefix = 'data:image/svg+xml;base64,';
      const content = captcha.img.startsWith(prefix)
        ? Buffer.from(captcha.img.slice(prefix.length), 'base64').toString('utf8')
        : captcha.img;
      await writeFile(captchaOut, content, 'utf8');
      process.stderr.write(`[login] 验证码 SVG 已保存至 ${captchaOut}（captchaId=${finalCaptchaId}）\n`);
    } else {
      process.stderr.write(`[login] 已获取验证码 captchaId=${finalCaptchaId}\n`);
      process.stderr.write('[login] 提示：可传入 --captcha-out captcha.svg 导出图片查看，或使用 --captcha-id / --verify-code。\n');
    }

    if (!finalVerifyCode) {
      finalVerifyCode = await promptText('请输入 4 位图片验证码: ');
    }
  }

  if (!finalVerifyCode || finalVerifyCode.length !== 4) {
    throw new CliError('图片验证码必须为 4 位字符。');
  }

  const data = await apiRequest({
    baseUrl,
    method: 'POST',
    path: '/auth/login',
    body: {
      username: resolvedUser,
      password: resolvedPassword,
      captchaId: finalCaptchaId,
      verifyCode: finalVerifyCode,
    },
    timeoutMs,
    secrets,
  });

  if (!data?.token) {
    throw new CliError('登录响应缺少 token 字段。');
  }
  return { username: resolvedUser, token: data.token };
}

async function cmdLogin(args) {
  const { values } = parseArgs({
    args,
    options: {
      'base-url': { type: 'string' },
      username: { type: 'string', short: 'u' },
      password: { type: 'string', short: 'p' },
      'captcha-id': { type: 'string' },
      'verify-code': { type: 'string' },
      'captcha-out': { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  const baseUrl = normalizeBaseUrl(values['base-url']);
  const timeoutMs = parseTimeoutMs(values['timeout-ms']);
  const result = await performLogin({
    baseUrl,
    username: values.username,
    password: values.password,
    captchaId: values['captcha-id'],
    verifyCode: values['verify-code'],
    captchaOut: values['captcha-out'],
    timeoutMs,
  });

  if (values.json) {
    console.log(JSON.stringify({ username: result.username, token: result.token }, null, 2));
  } else {
    process.stderr.write(`[login] 登录成功：${result.username}（token=${maskSecret(result.token)}）\n`);
    console.log(result.token);
  }
}

async function submitTicket({ baseUrl, token, spec, osImage, durationDays, purpose, clientRequestId, timeoutMs }) {
  if (!VALID_SPECS.has(spec)) {
    throw new CliError(`非法的 --spec：${spec}（可选：small / medium / large）`);
  }
  if (!VALID_OS_IMAGES.has(osImage)) {
    throw new CliError(`非法的 --os-image：${osImage}（可选：ubuntu-24.04 / debian-12 / rocky-9）`);
  }
  if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 90) {
    throw new CliError(`非法的 --days：${durationDays}（应为 1~90 的整数）`);
  }
  const trimmedPurpose = (purpose ?? '').trim();
  if (trimmedPurpose.length < 5 || trimmedPurpose.length > 500) {
    throw new CliError('用途说明（--purpose）必填，长度需在 5~500 个字符之间。');
  }
  if (!UUID_RE.test(clientRequestId)) {
    throw new CliError(`非法的 --client-request-id：${clientRequestId}（需为合法 UUID）`);
  }

  const data = await apiRequest({
    baseUrl,
    method: 'POST',
    path: '/res/tickets',
    token,
    body: {
      spec,
      osImage,
      durationDays,
      purpose: trimmedPurpose,
      clientRequestId,
    },
    timeoutMs,
    secrets: [token],
  });
  return { ...data, clientRequestId };
}

async function cmdSubmit(args) {
  const { values } = parseArgs({
    args,
    options: {
      'base-url': { type: 'string' },
      token: { type: 'string', short: 't' },
      spec: { type: 'string', default: 'small' },
      'os-image': { type: 'string', default: 'ubuntu-24.04' },
      days: { type: 'string', default: '7' },
      purpose: { type: 'string' },
      'client-request-id': { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  const baseUrl = normalizeBaseUrl(values['base-url']);
  const token = resolveBearerToken(values.token);
  const timeoutMs = parseTimeoutMs(values['timeout-ms']);
  const durationDays = Number(values.days);
  const clientRequestId = values['client-request-id'] || randomUUID();

  const result = await submitTicket({
    baseUrl,
    token,
    spec: values.spec,
    osImage: values['os-image'],
    durationDays,
    purpose: values.purpose,
    clientRequestId,
    timeoutMs,
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const ticket = result.ticket;
    console.log(
      `[submit] 工单 #${ticket.id} 已${result.replayed ? '幂等重放返回' : '提交'}：` +
        `status=${ticket.status} version=${ticket.version} clientRequestId=${result.clientRequestId}`,
    );
  }
}

async function cmdDetail(args) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      'base-url': { type: 'string' },
      token: { type: 'string', short: 't' },
      id: { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  const baseUrl = normalizeBaseUrl(values['base-url']);
  const token = resolveBearerToken(values.token);
  const timeoutMs = parseTimeoutMs(values['timeout-ms']);
  const rawId = values.id ?? positionals[0];
  if (!rawId) {
    throw new CliError('缺少工单编号：请传入位置参数 <id> 或 --id <id>。');
  }
  const id = parsePositiveInt(rawId, '工单编号');

  const data = await apiRequest({
    baseUrl,
    method: 'GET',
    path: `/res/tickets/${id}`,
    token,
    timeoutMs,
    secrets: [token],
  });

  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    const t = data.ticket;
    console.log(
      `[detail] 工单 #${t.id} status=${t.status} version=${t.version} ` +
        `round=${t.currentRound}/${t.roundLimit} applicant=${t.applicantName} (${t.applicantDeptName})`,
    );
    console.log(
      `  spec=${t.spec} osImage=${t.osImage} durationDays=${t.durationDays} ` +
        `instanceId=${t.instanceId ?? '-'} instanceIp=${t.instanceIp ?? '-'}`,
    );
    console.log(
      `  approval=${data.approval ? `${data.approval.decision} by ${data.approval.approverName}` : '待审批'} ` +
        `executions=${data.executions?.length ?? 0} events=${data.events?.length ?? 0}`,
    );
  }
}

async function cmdOpsSummary(args) {
  const { values } = parseArgs({
    args,
    options: {
      'base-url': { type: 'string' },
      token: { type: 'string', short: 't' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  const baseUrl = normalizeBaseUrl(values['base-url']);
  const token = resolveBearerToken(values.token);
  const timeoutMs = parseTimeoutMs(values['timeout-ms']);

  const data = await apiRequest({
    baseUrl,
    method: 'GET',
    path: '/res/ops/summary',
    token,
    timeoutMs,
    secrets: [token],
  });

  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(`[ops-summary] generatedAt=${data.generatedAt} redisAvailable=${data.redisAvailable}`);
    console.log(`  tickets=${JSON.stringify(data.tickets)}`);
    console.log(
      `  approvalPending=${data.approval?.pending ?? 0} oldestWaitingSeconds=${data.approval?.oldestWaitingSeconds ?? '-'}`,
    );
    console.log(
      `  workersOnline=${data.workers?.online ?? 0} queueDepth=${JSON.stringify(data.workers?.queueDepth ?? null)}`,
    );
  }
}

async function cmdDemoFlow(args) {
  const { values } = parseArgs({
    args,
    options: {
      'base-url': { type: 'string' },
      token: { type: 'string', short: 't' },
      'approver-token': { type: 'string' },
      'ops-token': { type: 'string' },
      username: { type: 'string', short: 'u' },
      password: { type: 'string', short: 'p' },
      'captcha-id': { type: 'string' },
      'verify-code': { type: 'string' },
      'captcha-out': { type: 'string' },
      spec: { type: 'string', default: 'small' },
      'os-image': { type: 'string', default: 'ubuntu-24.04' },
      days: { type: 'string', default: '7' },
      purpose: { type: 'string', default: `CLI 演示工单 ${new Date().toISOString()}` },
      'poll-ms': { type: 'string', default: '15000' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  const baseUrl = normalizeBaseUrl(values['base-url']);
  const timeoutMs = parseTimeoutMs(values['timeout-ms']);
  const pollMs = parsePositiveInt(values['poll-ms'], '--poll-ms');

  let applicantToken = resolveBearerToken(values.token, 'RES_API_TOKEN', false);
  if (!applicantToken) {
    if (!values.username && !process.env.RES_USERNAME) {
      throw new CliError(
        'demo-flow 需要会话令牌（--token / RES_API_TOKEN），或传入 --username / RES_USERNAME 进行登录。',
      );
    }
    const loginRes = await performLogin({
      baseUrl,
      username: values.username,
      password: values.password,
      captchaId: values['captcha-id'],
      verifyCode: values['verify-code'],
      captchaOut: values['captcha-out'],
      timeoutMs,
    });
    applicantToken = loginRes.token;
    console.log(`[demo-flow] 1. 已登录申请人 ${loginRes.username}（token=${maskSecret(applicantToken)}）`);
  } else {
    console.log(`[demo-flow] 1. 使用现有申请人 bearer token（token=${maskSecret(applicantToken)}）`);
  }

  const approverToken = resolveBearerToken(values['approver-token'], 'RES_APPROVER_TOKEN', false);
  const opsToken = resolveBearerToken(values['ops-token'], 'RES_OPS_TOKEN', false);
  const secrets = [applicantToken, approverToken, opsToken].filter(Boolean);

  const clientRequestId = randomUUID();
  const submitted = await submitTicket({
    baseUrl,
    token: applicantToken,
    spec: values.spec,
    osImage: values['os-image'],
    durationDays: Number(values.days),
    purpose: values.purpose,
    clientRequestId,
    timeoutMs,
  });
  let ticket = submitted.ticket;
  console.log(
    `[demo-flow] 2. 提交工单 #${ticket.id}（clientRequestId=${clientRequestId}, status=${ticket.status}, version=${ticket.version}）`,
  );

  // 演示同幂等键重放：再次提交相同 clientRequestId 应返回同一工单
  const replayed = await submitTicket({
    baseUrl,
    token: applicantToken,
    spec: values.spec,
    osImage: values['os-image'],
    durationDays: Number(values.days),
    purpose: values.purpose,
    clientRequestId,
    timeoutMs,
  });
  console.log(
    `[demo-flow] 3. 幂等校验：重复提交相同 clientRequestId 返回 #${replayed.ticket.id}（replayed=${replayed.replayed}）`,
  );

  if (approverToken) {
    const approved = await apiRequest({
      baseUrl,
      method: 'POST',
      path: `/res/tickets/${ticket.id}/approve`,
      token: approverToken,
      body: { version: ticket.version, comment: 'CLI demo-flow 自动同意' },
      timeoutMs,
      secrets,
    });
    ticket = approved;
    console.log(
      `[demo-flow] 4. 主管已同意（token=${maskSecret(approverToken)}, status=${ticket.status}, version=${ticket.version}）`,
    );

    const deadline = Date.now() + pollMs;
    while (ticket.status === 'PROVISIONING' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const detail = await apiRequest({
        baseUrl,
        method: 'GET',
        path: `/res/tickets/${ticket.id}`,
        token: applicantToken,
        timeoutMs,
        secrets,
      });
      ticket = detail.ticket;
    }
  }

  const finalDetail = await apiRequest({
    baseUrl,
    method: 'GET',
    path: `/res/tickets/${ticket.id}`,
    token: applicantToken,
    timeoutMs,
    secrets,
  });
  console.log(
    `[demo-flow] 5. 当前工单详情：#${finalDetail.ticket.id} status=${finalDetail.ticket.status} ` +
      `instanceId=${finalDetail.ticket.instanceId ?? '-'} events=${finalDetail.events?.length ?? 0}`,
  );

  let opsSummary = null;
  if (opsToken) {
    opsSummary = await apiRequest({
      baseUrl,
      method: 'GET',
      path: '/res/ops/summary',
      token: opsToken,
      timeoutMs,
      secrets,
    });
    console.log(
      `[demo-flow] 6. 运维概览：redisAvailable=${opsSummary.redisAvailable} workersOnline=${opsSummary.workers?.online ?? 0}`,
    );
  }

  if (values.json) {
    console.log(JSON.stringify({ clientRequestId, detail: finalDetail, opsSummary }, null, 2));
  }
}

function printHelp() {
  console.log(`资源工单薄客户端示例（Node 22 零依赖 CLI）

用法:
  node examples/ticket-cli.mjs <command> [options]

子命令:
  login         登录获取 bearer 会话 token（严禁在脚本硬编码口令）
  submit        提交工单（自动或通过 --client-request-id 传入 UUID 幂等键）
  detail <id>   查询工单详情
  ops-summary   查询运维概览（别名：ops-metrics）
  demo-flow     运行提交/幂等重放/详情查询（可选主管审批与运维概览）全流程

通用环境变量:
  RES_API_BASE         API 基础地址（默认 ${DEFAULT_BASE_URL}）
  RES_API_TOKEN        会话 bearer token（与登录口令严格分离）
  RES_USERNAME         登录用户名（仅 login / demo-flow 登录态使用）
  RES_PASSWORD         登录口令（仅 login / demo-flow 登录态使用，避免命令行明文暴露）
  RES_APPROVER_TOKEN   demo-flow 可选主管审批 bearer token
  RES_OPS_TOKEN        demo-flow 可选管理员/审计员 bearer token`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  switch (command) {
    case 'login':
      await cmdLogin(rest);
      return;
    case 'submit':
      await cmdSubmit(rest);
      return;
    case 'detail':
      await cmdDetail(rest);
      return;
    case 'ops-summary':
    case 'ops-metrics':
      await cmdOpsSummary(rest);
      return;
    case 'demo-flow':
      await cmdDemoFlow(rest);
      return;
    default:
      throw new CliError(`未知子命令：${command}（使用 --help 查看帮助）`);
  }
}

main().catch((error) => {
  for (const envKey of ['RES_PASSWORD', 'RES_API_TOKEN', 'RES_APPROVER_TOKEN', 'RES_OPS_TOKEN']) {
    trackSecret(process.env[envKey]);
  }
  const message = redactSecrets(error?.message || String(error), Array.from(trackedSecrets));
  const details = error instanceof CliError && error.details ? error.details : {};
  const metaParts = [];
  if (details.method && details.path) metaParts.push(`${details.method} ${details.path}`);
  if (details.httpStatus !== undefined) metaParts.push(`http=${details.httpStatus}`);
  if (details.code !== undefined) metaParts.push(`code=${details.code}`);
  const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join(' ')}]` : '';
  console.error(`[error]${metaSuffix} ${message}`);
  process.exit(1);
});
