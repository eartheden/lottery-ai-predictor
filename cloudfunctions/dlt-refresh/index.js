/**
 * 云端开奖刷新任务：在 CloudBase（国内网络）抓取体彩官方接口，
 * 生成静态快照后提交到 GitHub。定时器在 config.json 中配置。
 *
 * 安全约定：不返回 event/context/process.env；GITHUB_TOKEN 只用于服务端调用。
 */
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sendSafe, getAccessToken } = require('./agentmail');

const APP_DIR = path.join(__dirname, 'app');
const integrity = require(require('node:fs').existsSync(path.join(APP_DIR, 'scripts/integrity.cjs'))
  ? './app/scripts/integrity.cjs' : '../../scripts/integrity.cjs');
const REPO = process.env.GITHUB_REPO || 'eartheden/lottery-ai-predictor';
const BRANCH = process.env.GITHUB_BRANCH || 'main';

function log(...parts) {
  console.log('[dlt-refresh]', ...parts);
}

// 云函数代码目录只读，构建过程必须复制到 /tmp 再执行。
async function prepareWorkspace() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dlt-refresh-'));
  const workspace = path.join(base, 'app');
  await fs.cp(APP_DIR, workspace, { recursive: true });
  return workspace;
}

async function cleanup(workspace) {
  await fs.rm(path.dirname(workspace), { recursive: true, force: true }).catch(e => log('清理临时目录失败', e.message));
}

function runBuild(workspace) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(workspace, 'scripts', 'build-static.mjs')], {
      cwd: workspace,
      env: {
        ...process.env,
        USE_SNAPSHOT: '0',
        REQUIRE_LIVE: '1',
        SKIP_NOTIFY: '1',
        HOST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 90_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      log(stdout.trim().split('\n').slice(-5).join(' | '));
      if (timedOut) {
        reject(new Error('构建超时（超过 90 秒），已终止子进程'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`构建失败，退出码 ${code}：${stderr.slice(-800)}`));
        return;
      }
      resolve();
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 抓取 + 构建，失败自动重试（官方接口在 22:30 附近偶尔整体超时）。
 * 每次用全新 workspace，避免半成品数据污染下一次尝试。
 */
async function prepareAndBuild(maxAttempts = 2, previousSnapshot = null) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const attemptStarted = Date.now();
    let workspace;
    try {
      workspace = await prepareWorkspace();
      const prepMs = Date.now() - attemptStarted;
      const predRemote = await loadPredictions(workspace, previousSnapshot);
      const loadMs = Date.now() - attemptStarted - prepMs;
      await runBuild(workspace);
      const buildMs = Date.now() - attemptStarted - prepMs - loadMs;
      log(`阶段耗时 prep=${prepMs}ms loadPredictions=${loadMs}ms build=${buildMs}ms`);
      const built = JSON.parse(
        await fs.readFile(path.join(workspace, 'data', 'offline.json'), 'utf8'),
      );
      integrity.assertSnapshot(built);
      integrity.assertProgress(previousSnapshot, built);
      const priorBatches = predRemote.text ? JSON.parse(predRemote.text).batches : [];
      if (priorBatches.some(b => Number(b.baseIssue) > Number(built.latestIssue) ||
          (b.status === 'settled' && Number(b.targetIssue) > Number(built.latestIssue)))) {
        throw new Error('开奖期号落后于预测存档');
      }
      const archive = JSON.parse(await fs.readFile(path.join(workspace, 'data', 'predictions.json'), 'utf8'));
      integrity.assertArchive(built, archive);
      log(`构建成功（第 ${attempt}/${maxAttempts} 次，耗时 ${Date.now() - attemptStarted}ms）`);
      return { workspace, predRemote, bundle: built };
    } catch (error) {
      if (workspace) await cleanup(workspace);
      lastError = error;
      const failedAt = Date.now();
      log(`构建失败（第 ${attempt}/${maxAttempts} 次，耗时 ${failedAt - attemptStarted}ms）：${error.message}`);
      // 给后续保存/通知/告警留出余量，避免重试叠加逼近 300 秒函数上限被平台强杀
      if (attempt < maxAttempts && failedAt - attemptStarted < 115_000) {
        await sleep(20_000);
      } else break;
    }
  }
  throw lastError || new Error('构建失败');
}

const RETRYABLE_GITHUB = new Set([429, 500, 502, 503, 504]);

async function githubFetch(pathname, options = {}) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('缺少 GITHUB_TOKEN 环境变量');
  const url = `https://api.github.com/repos/${REPO}/contents/${pathname}`;
  const response = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dlt-cloud-refresh',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs || 30_000),
  });
  let data = null;
  let text = '';
  try {
    text = await response.text();
  } catch (error) {
    // 200 响应体读取中途超时/截断：必须当作可重试的网络错误抛出。
    // 以前这里吞掉异常返回 data=null，会被上层误判成“200 但文件为空”，
    // 导致 22:35 直接抛“线上快照读取失败”而不重试。
    throw new Error(`读取 GitHub 响应体失败（${options.timeoutMs || 30_000}ms 超时/中断）：${error.message}`);
  }
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error('GitHub 响应体不是完整 JSON（可能被截断）');
  }
  return { status: response.status, data, text, headers: response.headers };
}

/** GET/PUT 单次调用重试：网络错误、429、5xx（409/422 交由 githubPut 重读 sha 处理） */
async function githubApi(pathname, options = {}) {
  const maxAttempts = options.maxAttempts || 4;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response;
    try {
      response = await githubFetch(pathname, options);
    } catch (error) {
      lastError = error;
      log(`GitHub 网络异常（第 ${attempt}/${maxAttempts} 次）：${error.message}`);
      if (attempt < maxAttempts) await sleep(400 * attempt);
      continue;
    }
    if (RETRYABLE_GITHUB.has(response.status)) {
      lastError = new Error(`GitHub API ${response.status}：${response.data?.message || '临时错误'}`);
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 700 * attempt;
      log(`GitHub API ${response.status}，${wait}ms 后重试（第 ${attempt}/${maxAttempts} 次）`);
      if (attempt < maxAttempts) await sleep(wait);
      continue;
    }
    if (response.status !== 404 && (response.status < 200 || response.status >= 300)) {
      throw new Error(`GitHub API ${response.status}：${response.data?.message || '请求失败'}`);
    }
    return response;
  }
  throw lastError || new Error('GitHub API 请求失败');
}

/**
 * 文件写入统一入口：每次重新读取最新 sha；遇到 409/422（并行提交冲突）
 * 重读 sha 重新应用变更，而不是盲目重发旧 sha。
 */
async function githubPut(pathname, text, message, guard) {
  const content = Buffer.from(text).toString('base64');
  let lastError = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let sha, current;
    try {
      current = await githubApi(`${pathname}?ref=${BRANCH}&t=${Date.now()}`, {
        timeoutMs: text.length > 100_000 ? 70_000 : 30_000,
        maxAttempts: text.length > 100_000 ? 2 : 4,
      });
      if (current.status === 200) {
        // 上一次 PUT 可能已成功但响应丢失：内容已一致就不重复提交
        try {
          if (Buffer.from(current.data?.content || '', 'base64').toString('utf8') === text) {
            return { status: 200, data: current.data, deduped: true };
          }
        } catch {
          /* 比较失败按正常流程继续写 */
        }
        sha = current.data?.sha;
      }
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(500 * attempt);
      continue;
    }
    let response;
    // 每次重读 SHA 后也要重验业务前提，不能用旧结果覆盖并发写入。
    if (guard) guard(current);
    try {
      response = await githubFetch(pathname, {
        method: 'PUT',
        body: {
          message,
          content,
          branch: BRANCH,
          ...(sha ? { sha } : {}),
        },
        timeoutMs: text.length > 100_000 ? 60_000 : 30_000,
      });
    } catch (error) {
      lastError = error;
      log(`写入 ${pathname} 网络异常（第 ${attempt}/4 次）：${error.message}`);
      if (attempt < 4) await sleep(500 * attempt);
      continue;
    }
    if (response.status === 200 || response.status === 201) return response;
    lastError = new Error(`GitHub API ${response.status}：${response.data?.message || '写入失败'}`);
    if (response.status === 409 || response.status === 422 || RETRYABLE_GITHUB.has(response.status)) {
      log(`写入 ${pathname} 冲突/临时失败（${response.status}），重读后重试 ${attempt}/4`);
      if (attempt < 4) await sleep(350 * attempt + Math.floor(Math.random() * 250));
      continue;
    }
    throw lastError;
  }
  throw lastError || new Error(`写入 ${pathname} 失败`);
}

function snapshotSignature(bundle) {
  if (!bundle?.draws) return '';
  // 排除本次构建的时间戳和衰减权重，保留号码、结算、奖级及下期开奖时间。
  const data = [bundle.latestIssue, bundle.nextDrawAt, bundle.overview?.game, bundle.draws, bundle.analysis,
    bundle.prediction?.activeBatch, bundle.prediction?.batches, bundle.prediction?.mathPrediction];
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

function guardSnapshot(current, bundle) {
  if (current.status === 404) return;
  const text = decodeGithubFile(current);
  if (!text) throw new Error('无法核实线上快照，停止覆盖');
  const prior = JSON.parse(text);
  integrity.assertProgress(prior, bundle);
  if (String(prior.latestIssue) === String(bundle.latestIssue)) {
    const priorBatch = prior.prediction?.activeBatch;
    if (priorBatch?.results?.length && priorBatch.id !== bundle.prediction.activeBatch.id) {
      throw new Error('同一期已有其他预测批次，停止覆盖');
    }
  }
}

/**
 * 云函数在临时目录中构建，包内存档仅供首次部署使用。
 * 从 GitHub 拉取持久化的预测存档写进 workspace，让 server.mjs 能结算上一批号码；
 * 构建完再写回，形成闭环。否则每期都只有新生成的一批，历史战绩全丢，
 * 开奖邮件也读不到对应批次 → 战绩模块被静默跳过。
 */
const SNAPSHOT_META_PATH = 'data/cloud-snapshot-meta.json';

// 摘要仅供排查，判重和恢复必须读取实际发布的快照。
async function loadPreviousSnapshot() {
  // 535KB 快照在 CloudBase→GitHub 读偶发 >45s；给 70s 宽限，最多 2 次尝试
  // （2×70s 上限仍远小于函数 300s 预算，给构建/发信留足余量）
  const current = await githubApi(`data/offline.json?ref=${BRANCH}&t=${Date.now()}`, {
    timeoutMs: 70_000,
    maxAttempts: 2,
  });
  if (current.status === 404) return { previous: null, valid: false };
  const text = decodeGithubFile(current);
  if (!text) throw new Error('线上快照读取失败');
  const previous = JSON.parse(text);
  try {
    integrity.assertSnapshot(previous);
    return { previous, valid: true };
  } catch (error) {
    log('线上快照校验失败，尝试从存档和官方数据恢复：', error.message);
    return { previous, valid: false };
  }
}

async function saveSnapshotMeta(bundle, result = {}) {
  const meta = {
    latestIssue: String(bundle.latestIssue || ''),
    nextDrawAt: bundle.nextDrawAt || null,
    snapshotHash: snapshotSignature(bundle),
    updatedAt: new Date().toISOString(),
  };
  try {
    await githubPut(SNAPSHOT_META_PATH, JSON.stringify(meta, null, 2), `chore: 更新云端快照摘要 ${meta.latestIssue}`);
    result.snapshotMetaSaved = true;
  } catch (error) {
    result.snapshotMetaSaved = false;
    result.snapshotMetaError = error.message;
    log('快照摘要写入失败（不影响完整快照校验）：', error.message);
  }
}

async function loadPredictions(workspace, previous) {
  const remote = await githubApi(`data/predictions.json?ref=${BRANCH}&t=${Date.now()}`);
  const file = path.join(workspace, 'data', 'predictions.json');
  const text = decodeGithubFile(remote);
  if (remote.status !== 404 && !text) throw new Error('无法读取远端预测存档，停止写入');
  // 两个远端文件都不存在时，才允许首次部署使用包内种子。
  if (!text && !previous) return { status: remote.status, sha: undefined };
  const archive = text ? JSON.parse(text) : { batches: [] };
  const batches = integrity.recoverBatches(archive.batches, previous);
  if (!batches.length) throw new Error('预测存档为空，停止覆盖');
  const recovered = JSON.stringify(batches) !== JSON.stringify(archive.batches);
  if (recovered) log('从已发布快照恢复原始预测，恢复后批次总数', batches.length);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, recovered ? JSON.stringify({ ...archive, batches }, null, 2) : text, 'utf8');
  return { status: remote.status, sha: remote.data?.sha, text };
}

async function savePredictions(workspace, remote, result) {
  const file = path.join(workspace, 'data', 'predictions.json');
  const text = await fs.readFile(file, 'utf8');
  const batches = JSON.parse(text)?.batches;
  if (!Array.isArray(batches) || !batches.length) throw new Error('预测存档不可用');
  const latestTarget = batches[0]?.targetIssue || '';
  if (remote?.text === text) {
    result.predictionsSaved = true;
    result.predictionsUnchanged = true;
    result.predictionsBatches = batches.length;
    return;
  }
  await githubPut('data/predictions.json', text, `chore: 云端更新预测存档 ${latestTarget}`, current => {
    if (current.data?.sha !== remote.sha) {
      // 两个定时实例同时完成同一批次时，先提交的一方负责后续发布和通知。
      const currentBatches = JSON.parse(decodeGithubFile(current) || '{}').batches;
      if (currentBatches?.[0]?.id === batches[0].id &&
          JSON.stringify(currentBatches[0].results) === JSON.stringify(batches[0].results)) {
        throw Object.assign(new Error('同批次已由其他实例接手'), { code: 'REFRESH_BUSY' });
      }
      throw new Error('预测存档已被其他任务更新，等待重新构建');
    }
  });
  result.predictionsSaved = true;
  result.predictionsBatches = batches.length;
}

/** 用 notify.mjs 的模板函数生成两类邮件（子进程 import ESM，输出 JSON） */
function buildMessages(workspace) {
  return new Promise((resolve, reject) => {
    const script = `
      import fs from 'node:fs';
      import { buildMessage, buildPredictionMessage } from ${JSON.stringify(path.join(workspace, 'scripts', 'notify.mjs'))};
      const bundle = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(workspace, 'data', 'offline.json'))}, 'utf8'));
      const out = { result: buildMessage(bundle) };
      if (bundle.prediction && bundle.prediction.activeBatch) {
        out.prediction = buildPredictionMessage(bundle.prediction.activeBatch);
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: workspace,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 30_000);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('生成邮件超时（超过 30 秒）'));
      if (code !== 0) return reject(new Error(`生成邮件失败：${stderr.slice(-500)}`));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error(`解析邮件失败：${e.message}`)); }
    });
  });
}

const NOTIFY_STATE_PATH = 'data/cloud-notify-state.json';

function decodeGithubFile(remote) {
  if (remote?.status !== 200 || !remote.data?.content) return null;
  try {
    return Buffer.from(remote.data.content, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

async function loadNotifyState() {
  const remote = await githubApi(`${NOTIFY_STATE_PATH}?ref=${BRANCH}&t=${Date.now()}`);
  let state = { lastResultIssue: '', lastPredictionBatchId: '' };
  const text = decodeGithubFile(remote);
  if (text) {
    try {
      state = { ...state, ...JSON.parse(text) };
    } catch {
      throw new Error('通知台账损坏，停止重复发送');
    }
  }
  if (remote.status === 200 && !text) throw new Error('通知台账不可读');
  return { state, sha: remote.data?.sha };
}

async function saveNotifyState(state, sha) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  const saved = await githubPut(NOTIFY_STATE_PATH, JSON.stringify(next, null, 2), 'chore: 更新云端通知状态', current => {
    if (current.data?.sha !== sha) throw Object.assign(new Error('通知台账已被并发修改'), { code: 'NOTIFY_CONFLICT' });
  });
  const newSha = saved.data?.content?.sha || saved.data?.sha;
  if (!newSha) throw new Error('通知台账缺少写入凭证');
  state.updatedAt = next.updatedAt;
  return newSha;
}

/**
 * 持久化通知台账（相当于最小 outbox/ledger）：
 * - 发送成功才推进 state，崩溃/失败后下一次窗口会自动补发；
 * - 已成功的开奖结果/预测批次不会重复发；
 * - 预测必须晚于对应期开奖结果，结果没发成功就跳过预测等下次补；
 * - force=true 用于人工 sendEmailNow 补发。
 */
async function deliverNotifications(workspace, bundle, result, { force = false } = {}) {
  if (process.env.SKIP_EMAIL === '1') {
    log('SKIP_EMAIL=1，跳过云端邮件');
    return { attempted: false };
  }
  const issue = String(bundle?.latestIssue || '');
  const activeBatch = bundle?.prediction?.activeBatch || null;
  const batchId = activeBatch?.id ? String(activeBatch.id) : '';
  let messages = null;
  let auth = null;
  let attempted = false;
  result.emails = result.emails || {};
  let state, sha, owned = false;
  const skipBusy = () => {
    log('已有实例正在处理通知，跳过本次发信和心跳');
    result.notificationBusy = true;
    return { attempted: false, busy: true };
  };

  try {
    ({ state, sha } = await loadNotifyState());
    if (Date.parse(state.lease?.until) > Date.now()) return skipBusy();
    if (Number(state.lastResultIssue) > Number(issue)) throw new Error('禁止回退通知期号');
    if (!batchId) throw new Error('缺少下期预测，停止发送');
    const needResult = force || String(state.lastResultIssue || '') !== issue;
    const needPrediction = !!activeBatch && (force || String(state.lastPredictionBatchId || '') !== batchId);

    if (!needResult && !needPrediction) return { attempted: false };

    // 先以文件 SHA 争抢发送权，6 分钟长于函数最长执行时间，短于相邻重试间隔。
    state.lease = { id: randomUUID(), until: new Date(Date.now() + 360_000).toISOString() };
    try {
      sha = await saveNotifyState(state, sha);
      owned = true;
    } catch (error) {
      if (error.code === 'NOTIFY_CONFLICT') return skipBusy();
      throw error;
    }
    const buildOnce = async () => {
      if (!messages) messages = await buildMessages(workspace);
      return messages;
    };
    const authOnce = async () => {
      if (!auth) auth = await getAccessToken(githubApi);
      return auth;
    };

    // 1) 开奖结果先发
    if (needResult) {
      const m = await buildOnce();
      if (!m.result?.html) throw new Error('开奖邮件组稿失败');
      {
        attempted = true;
        const { access, aliasId } = await authOnce();
        const sent = await sendSafe(access, aliasId, {
          subject: m.result.title,
          html: m.result.html,
        });
        result.emails.result = sent;
        if (sent.sent) {
          state.lastResultIssue = issue;
          state.lastResultTitle = m.result.title;
          state.lastResultSentAt = new Date().toISOString();
          sha = await saveNotifyState(state, sha);
        }
      }
    } else {
      log(`开奖结果 ${issue} 已通知过，跳过重复发送`);
    }

    // 2) 下期预测：必须在对应开奖结果发出之后
    const resultReady = needResult ? result.emails.result?.sent === true : String(state.lastResultIssue || '') === issue;
    if (needPrediction) {
      if (!resultReady) {
        log('开奖结果尚未发送成功，暂缓下期预测，等待下一窗口补发');
        result.emails.predictionSkipped = 'result_not_sent';
      } else if (!activeBatch) {
        result.emails.predictionSkipped = 'no_active_batch';
      } else {
        const m = await buildOnce();
        if (!m.prediction?.html) throw new Error('预测邮件组稿失败');
        {
          attempted = true;
          const { access, aliasId } = await authOnce();
          const sent = await sendSafe(access, aliasId, {
            subject: m.prediction.title,
            html: m.prediction.html,
          });
          result.emails.prediction = sent;
          if (sent.sent) {
            state.lastPredictionBatchId = batchId;
            state.lastPredictionTitle = m.prediction.title;
            state.lastPredictionSentAt = new Date().toISOString();
            sha = await saveNotifyState(state, sha);
          }
        }
      }
    } else {
      log(`下期预测 ${batchId || '—'} 已通知过，跳过重复发送`);
    }
  } catch (error) {
    log('邮件环节异常：', error.message);
    result.emails.error = error.message;
    attempted = true;
  } finally {
    if (owned) {
      delete state.lease;
      try {
        await saveNotifyState(state, sha);
      } catch (error) {
        result.emails.error ||= '释放通知锁失败：' + error.message;
      }
    }
  }
  if (result.emails.error || ['result', 'prediction'].some(k => result.emails[k]?.sent === false)) {
    result.code = -1;
    result.message = '通知失败，等待下一窗口补发';
  }
  return { attempted };
}

// 每次运行留痕：验证 GitHub 写权限，也方便外部看门狗判断云端任务是否按时执行。
async function writeRunRecord(bundle, result = {}) {
  const pathname = 'data/cloud-last-run.json';
  let prior = null;
  try {
    const text = decodeGithubFile(await githubApi(`${pathname}?ref=${BRANCH}`));
    if (text) prior = JSON.parse(text);
  } catch {
    prior = null;
  }
  const emailFailed =
    !!result.emails?.error ||
    ['result', 'prediction'].some((key) => result.emails?.[key]?.sent === false);
  const nowIso = new Date().toISOString();
  const content = JSON.stringify(
    {
      lastRunAt: nowIso,
      lastSuccessAt: emailFailed ? prior?.lastSuccessAt || null : nowIso,
      status: emailFailed ? 'email_failed' : 'ok',
      issue: bundle.latestIssue,
      draws: bundle.draws.length,
      pushed: !!result.pushed,
      emails: result.emails || null,
      source: 'cloudbase-dlt-refresh',
    },
    null,
    2,
  );
  await githubPut(pathname, content, `chore: 云端刷新运行记录 ${bundle.latestIssue}`);
}

async function writeRunRecordSafe(bundle, result) {
  try {
    await writeRunRecord(bundle, result);
    result.runRecord = true;
  } catch (error) {
    result.runRecord = false;
    result.runRecordError = error.message;
    log('运行记录写入失败：', error.message);
  }
}

function beijingDay(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 失败也写入 GitHub，避免日志服务未开通时完全静默。
 * 返回 true 表示今天第一次失败，需要额外发告警邮件（同一天后续窗口不重复发）。
 */
async function writeFailureRecord(error) {
  let shouldAlert = true;
  try {
    const pathname = 'data/cloud-last-run.json';
    const current = await githubApi(pathname);
    let prior = null;
    if (current.status === 200 && current.data?.content) {
      try {
        prior = JSON.parse(Buffer.from(current.data.content, 'base64').toString('utf8'));
      } catch {
        prior = null;
      }
    }
    const today = beijingDay(Date.now());
    // 当天已经成功推送过（lastSuccessAt 是今天）：备份窗口偶发失败属于冗余重试失败，
    // 用户已收到本期邮件，不能再发「推送失败」误报告警（否则 22:50/23:10 慢一次就误报）。
    const succeededToday = !!prior?.lastSuccessAt && beijingDay(prior.lastSuccessAt) === today;
    if ((prior?.status === 'error' && prior?.lastRunAt && beijingDay(prior.lastRunAt) === today) || succeededToday) {
      shouldAlert = false;
    }
    const content = JSON.stringify(
      {
        lastRunAt: new Date().toISOString(),
        lastSuccessAt: prior?.lastSuccessAt || null,
        status: 'error',
        error: String(error?.message || error).slice(0, 600),
        issue: prior?.lastRunAt && beijingDay(prior.lastRunAt) === today ? prior.issue || null : prior?.issue || null,
        afterSuccess: succeededToday,
        alerted: shouldAlert,
        source: 'cloudbase-dlt-refresh',
      },
      null,
      2,
    );
    await githubPut(pathname, content, 'chore: 云端刷新失败记录');
  } catch (recordError) {
    log('失败记录写入失败：', recordError.message);
  }
  return shouldAlert;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

/** 失败告警邮件（纯文本 HTML，不依赖开奖快照） */
async function sendFailureAlert(error) {
  if (process.env.SKIP_EMAIL === '1') return;
  try {
    const { access, aliasId } = await getAccessToken(githubApi);
    const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    const html = `<div style="font-family:sans-serif;line-height:1.7;color:#222">
      <h2 style="color:#b91c1c">大乐透开奖推送失败</h2>
      <p>时间：${escapeHtml(time)}</p>
      <p>原因：${escapeHtml(String(error?.message || error).slice(0, 500))}</p>
      <p>系统会在后续定时窗口（22:50、23:10）自动重试；如仍失败，请查看 GitHub 仓库 <code>data/cloud-last-run.json</code>。</p>
    </div>`;
    const sent = await sendSafe(access, aliasId, {
      subject: '【异常】大乐透开奖推送失败',
      html,
    });
    log('失败告警邮件：', sent.sent ? '已发送' : sent.error);
  } catch (alertError) {
    log('失败告警邮件发送失败：', alertError.message);
  }
}

exports.main = async (event = {}) => {
  const startedAt = Date.now();
  let work;
  try {
    const { previous, valid } = await loadPreviousSnapshot();
    const { workspace, predRemote, bundle } = await prepareAndBuild(2, previous);
    work = workspace;
    // 显式发信入口：人工补发（强制两封都发），不改线上快照数据。
    if (event.sendEmailNow === true && !event.dryRun) {
      const result = { code: 0, action: 'sendEmailNow' };
      // 补发不改快照，但构建过程可能结算了批次，把结算结果写回以免下期又丢。
      await savePredictions(workspace, predRemote, result);
      await deliverNotifications(workspace, bundle, result, { force: true });
      result.elapsedMs = Date.now() - startedAt;
      return result;
    }

    log('开始云端刷新');

    const result = {
      code: 0,
      issue: bundle.latestIssue,
      draws: bundle.draws.length,
      pushed: false,
      runRecord: false,
      dryRun: event.dryRun === true,
    };

    if (event.dryRun === true) {
      log('dryRun：跳过 GitHub 推送');
      result.message = 'dryRun 校验通过';
      result.elapsedMs = Date.now() - startedAt;
      return result;
    }

    // 场景 A：快照与线上一致（重试窗口 / 重复触发 / 休市）
    if (valid && snapshotSignature(previous) === snapshotSignature(bundle)) {
      log(`期号 ${bundle.latestIssue} 与线上一致，跳过快照提交`);
      result.message = '无新开奖';
      let wrote = false;

      // 1) 预测存档若有变化（例如上一窗口推送快照后崩溃，没来得及保存）继续补齐
      const predFile = path.join(workspace, 'data', 'predictions.json');
      let localPredText = null;
      try {
        localPredText = await fs.readFile(predFile, 'utf8');
      } catch {
        localPredText = null;
      }
      if (!localPredText || !predRemote?.text || localPredText !== predRemote.text) {
        await savePredictions(workspace, predRemote, result);
        wrote = true;
      }

      // 2) 通知台账补偿：上一窗口若推送成功但发信失败/崩溃，这里自动补发且不重复
      const notify = await deliverNotifications(workspace, bundle, result, { force: false });
      if (notify.busy) return { ...result, elapsedMs: Date.now() - startedAt };
      if (notify.attempted) wrote = true;

      // 3) 每日一次成功心跳：让外部看门狗能判断“今天云端确实成功跑过”
      if (!wrote) {
        let prior = null;
        try {
          const text = decodeGithubFile(await githubApi(`data/cloud-last-run.json?ref=${BRANCH}`));
          if (text) prior = JSON.parse(text);
        } catch {
          prior = null;
        }
        if (prior?.status !== 'ok' || prior?.issue !== bundle.latestIssue || beijingDay(prior?.lastSuccessAt) !== beijingDay(Date.now())) wrote = true;
      }

      if (wrote) {
        await writeRunRecordSafe(bundle, result);
      } else {
        result.skippedWrites = true;
      }
      result.elapsedMs = Date.now() - startedAt;
      return result;
    }

    // 场景 B：有新开奖 → 用带冲突重试的 githubPut 推快照
    await savePredictions(workspace, predRemote, result);
    const pushed = await githubPut(
      'data/offline.json',
      JSON.stringify(bundle),
      `data: 云端刷新开奖快照 ${bundle.latestIssue}`,
      current => guardSnapshot(current, bundle),
    );
    result.pushed = true;
    result.commit = pushed.data?.commit?.sha?.slice(0, 7) || null;
    result.message = '已推送到 GitHub';

    // 先开奖结果、再下期预测；通知台账推送成功才落账，失败会在后续窗口自动补发
    const notify = await deliverNotifications(workspace, bundle, result, { force: false });
    if (notify.busy) return { ...result, elapsedMs: Date.now() - startedAt };
    await saveSnapshotMeta(bundle, result);
    await writeRunRecordSafe(bundle, result);

    result.elapsedMs = Date.now() - startedAt;
    log(`完成：${bundle.latestIssue} 期，提交 ${result.commit}`);
    return result;
  } catch (error) {
    if (error.code === 'REFRESH_BUSY') {
      return { code: 0, refreshBusy: true, message: error.message, elapsedMs: Date.now() - startedAt };
    }
    log('失败：', error.message);
    const shouldAlert = !event.dryRun && await writeFailureRecord(error);
    if (shouldAlert) await sendFailureAlert(error);
    return {
      code: -1,
      message: error.message,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (work) await cleanup(work);
  }
};

// 供单元测试注入 mocked fetch 校验重试/超时边界（不影响线上入口）
exports.__test = { githubFetch, githubApi };
