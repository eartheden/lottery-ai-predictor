/**
 * 云端 Agent Mail 发信模块。
 *
 * 凭据：refresh token 单次轮换，密文存 GitHub（公开仓库里只有 AES-256-GCM 密文，
 * 解密密钥 AGENTLY_STATE_KEY 只在云函数环境变量里）。每次发信：
 *   1) 读密文 → 解密 → 用 refresh_token 换 access_token（返回新 refresh_token）
 *   2) 新 refresh_token 加密后写回 GitHub
 *   3) 调 Agent Mail send API（两步确认）发信
 *
 * 云函数不能 import ESM 的 notify.mjs，故邮件 HTML 由主函数用子进程生成后传入。
 */
const crypto = require('node:crypto');

const API_HOST = 'api.agent.qq.com';
const AUTH_HOST = 'auth.agent.qq.com';
const STATE_PATH = 'data/agent-mail-state.json';
const DEFAULT_CLIENT_ID = 'cli_002e8cd10ab41877';
const DEFAULT_ALIAS_ID = 'alias_Ye4yefiBf5NRnH0d5rdvXBG9mNQawEUAd0k';
const DEFAULT_TO = 'loeloop@163.com';

function log(...parts) {
  console.log('[agentmail]', ...parts);
}

function keyFromEnv() {
  const raw = process.env.AGENTLY_STATE_KEY;
  if (!raw) throw new Error('缺少 AGENTLY_STATE_KEY 环境变量');
  // 支持 base64url 或任意口令，统一派生 32 字节密钥。
  return crypto.createHash('sha256').update(raw).digest();
}

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFromEnv(), iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, enc].map((b) => b.toString('base64url')).join('.');
}

function decrypt(blob) {
  const [ivB64, tagB64, encB64] = String(blob || '').split('.');
  if (!ivB64 || !tagB64 || !encB64) throw new Error('密文格式错误');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    keyFromEnv(),
    Buffer.from(ivB64, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encB64, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

function httpsJson(host, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = require('node:https').request(
      {
        hostname: host,
        path: pathname,
        method,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
        timeout: 30_000,
      },
      (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(text); } catch { /* 非 JSON */ }
          resolve({ status: res.statusCode, data, text });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.end(payload);
  });
}

function formTokenRequest(refreshToken) {
  const qs = require('node:querystring').stringify({
    client_id: process.env.AGENTLY_CLIENT_ID || DEFAULT_CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  return new Promise((resolve, reject) => {
    const req = require('node:https').request(
      {
        hostname: AUTH_HOST,
        path: '/oauth/token',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(qs),
        },
        timeout: 30_000,
      },
      (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(text); } catch { /* 非 JSON */ }
          resolve({ status: res.statusCode, data, text });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.end(qs);
  });
}

/**
 * githubApi 由主函数注入：githubApi(pathname, {method, body}) -> {status, data}
 * 用于读写加密状态文件。
 */
async function loadRefreshToken(githubApi) {
  const res = await githubApi(`${STATE_PATH}?ref=main`);
  if (res.status !== 200 || !res.data?.content) throw new Error('GitHub 上没有 agent-mail-state.json');
  const plain = Buffer.from(res.data.content, 'base64').toString('utf8');
  const state = JSON.parse(plain);
  return { refreshToken: decrypt(state.cipher), sha: res.data.sha };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function saveRefreshToken(githubApi, refreshToken, initialSha) {
  const content = JSON.stringify(
    { cipher: encrypt(refreshToken), updatedAt: new Date().toISOString(), v: 1 },
    null,
    2,
  );
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let sha = initialSha;
    if (attempt > 1) {
      // 409/422 等并发冲突：重新读取最新 sha 再写，避免覆盖失败或丢密文
      const current = await githubApi(`${STATE_PATH}?ref=main`);
      sha = current.status === 200 ? current.data?.sha : undefined;
    }
    try {
      await githubApi(STATE_PATH, {
        method: 'PUT',
        body: {
          message: 'chore: 更新云端邮件令牌（加密）',
          content: Buffer.from(content).toString('base64'),
          branch: 'main',
          sha,
        },
      });
      return;
    } catch (error) {
      lastError = error;
      log(`回写令牌密文失败（第 ${attempt}/3 次）：${error.message}`);
      if (attempt < 3) await sleep(300 * attempt);
    }
  }
  throw lastError || new Error('回写令牌密文失败');
}

/**
 * refresh token 单次轮换：并发实例可能已把旧 token 用掉（赢家已回写新 token）。
 * 失败时重新读取 GitHub 上的最新刷新令牌再试一次，避免重复窗口/手动补发互相踩踏。
 */
async function refreshAccessToken(githubApi) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const { refreshToken, sha } = await loadRefreshToken(githubApi);
    const res = await formTokenRequest(refreshToken);
    if (res.status === 200 && res.data?.access_token) {
      const nextRefresh = res.data.refresh_token || refreshToken;
      await saveRefreshToken(githubApi, nextRefresh, sha);
      log('令牌已刷新并回写（新 refresh 长度', nextRefresh.length, '）');
      return res.data.access_token;
    }
    lastError = new Error(
      `刷新令牌失败：HTTP ${res.status} ${res.data?.error_description || res.data?.error || res.text.slice(0, 120)}`,
    );
    log(`刷新令牌失败（第 ${attempt}/2 次）：`, lastError.message);
    if (attempt < 2) await sleep(800);
  }
  throw lastError || new Error('刷新令牌失败');
}

/** 动态获取当前账号的主 alias（改名后旧 alias_id 会失效，必须实时取） */
async function getPrimaryAlias(accessToken) {
  const res = await httpsJson(API_HOST, '/v1/me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status !== 200 || !res.data?.data?.aliases?.length) {
    throw new Error(`GetMe 失败：HTTP ${res.status} ${res.text.slice(0, 160)}`);
  }
  const aliases = res.data.data.aliases;
  const alias = aliases.find((a) => a.is_primary) || aliases[0];
  log('当前发件别名：', alias.email, alias.alias_id);
  return alias.alias_id;
}

/** 两步确认发信 */
async function sendMail(accessToken, aliasId, { subject, html, to }) {
  aliasId = aliasId || process.env.AGENTLY_ALIAS_ID || DEFAULT_ALIAS_ID;
  const recipient = process.env.NOTIFY_EMAIL_TO || to || DEFAULT_TO;
  const pathname = `/v1/aliases/${encodeURIComponent(aliasId)}/messages/send`;
  const payload = {
    subject,
    body: html,
    body_format: 'HTML',
    to: [{ email: recipient }],
  };
  const headers = { Authorization: `Bearer ${accessToken}` };

  const first = await httpsJson(API_HOST, pathname, { method: 'POST', headers, body: payload });
  if (first.status === 200) return { queued: first.data?.queued !== false, confirmation: false };
  if (first.status !== 428) {
    throw new Error(`发信失败：HTTP ${first.status} ${first.text.slice(0, 200)}`);
  }
  // 428 响应里带 confirmation_token；优先结构化解析，失败时从原文正则提取
  const confirmationToken =
    first.data?.details?.confirmation_token ||
    (first.text.match(/"confirmation_token"\s*:\s*"([^"]+)"/) || [])[1];
  if (!confirmationToken) {
    throw new Error(`发信失败：428 响应缺少 confirmation_token：${first.text.slice(0, 200)}`);
  }
  const second = await httpsJson(API_HOST, pathname, {
    method: 'POST',
    headers,
    body: { ...payload, confirmation_token: confirmationToken },
  });
  if (second.status !== 200) {
    throw new Error(`发信确认失败：HTTP ${second.status} ${second.text.slice(0, 200)}`);
  }
  return { queued: !!second.data?.queued, confirmation: true };
}

/** 发一封邮件（复用已取到的 access token）；返回 {sent, error}（不抛） */
async function sendSafe(access, aliasId, message) {
  try {
    const r = await sendMail(access, aliasId, message);
    if (!r.queued) throw new Error('邮件服务未确认入队');
    log('已发出：', message.subject, r);
    return { sent: true, ...r };
  } catch (error) {
    log('发信失败：', error.message);
    return { sent: false, error: error.message };
  }
}

/** 刷新一次令牌 + 取一次 alias，供多封邮件共用 */
async function getAccessToken(githubApi) {
  const access = await refreshAccessToken(githubApi);
  const aliasId = await getPrimaryAlias(access);
  return { access, aliasId };
}

module.exports = { sendSafe, getAccessToken, encrypt, decrypt };
