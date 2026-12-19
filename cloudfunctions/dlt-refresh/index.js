/**
 * 云端开奖刷新任务：在 CloudBase（国内网络）抓取体彩官方接口，
 * 生成静态快照后提交到 GitHub。定时器在 config.json 中配置。
 *
 * 安全约定：不返回 event/context/process.env；GITHUB_TOKEN 只用于服务端调用。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sendSafe, getAccessToken } = require('./agentmail');

const APP_DIR = path.join(__dirname, 'app');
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
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('error', reject);
    child.once('close', (code) => {
      log(stdout.trim().split('\n').slice(-5).join(' | '));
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
    try {
      const workspace = await prepareWorkspace();
      const predRemote = await loadPredictions(workspace);
      await runBuild(workspace);
      const built = JSON.parse(
        await fs.readFile(path.join(workspace, 'data', 'offline.json'), 'utf8'),
      );
      if (!built?.latestIssue || !Array.isArray(built.draws)) {
        throw new Error('生成的快照缺少期号或开奖列表');
      }
      // 已过下期开奖时间却仍只抓到旧期号：视为上游未更新，进入重试而不是静默“无新开奖”
      if (previousSnapshot && drawSignature(previousSnapshot) === drawSignature(built)) {
        const dueAt = Date.parse(previousSnapshot.nextDrawAt || '') + 10 * 60 * 1000;
        if (Number.isFinite(dueAt) && Date.now() > dueAt) {
          throw new Error(
            `已过开奖时间（${previousSnapshot.nextDrawAt}）但上游仍只返回 ${built.latestIssue} 期，可能尚未更新`,
          );
        }
      }
      return { workspace, predRemote, bundle: built };
    } catch (error) {
      lastError = error;
      log(`构建失败（第 ${attempt}/${maxAttempts} 次）：${error.message}`);
      if (attempt < maxAttempts) await sleep(20_000);
    }
  }
  throw lastError || new Error('构建失败');
}

async function githubApi(pathname, options = {}) {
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
    signal: AbortSignal.timeout(30_000),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok && response.status !== 404) {
    throw new Error(`GitHub API ${response.status}：${data?.message || '请求失败'}`);
  }
  return { status: response.status, data };
}

function drawSignature(bundle) {
  return `${bundle?.latestIssue || ''}|${JSON.stringify(bundle?.draws?.[0] || null)}`;
}

/**
 * 云函数每次在全新的 /tmp workspace 构建，predictions.json 不会随代码打包。
 * 从 GitHub 拉取持久化的预测存档写进 workspace，让 server.mjs 能结算上一批号码；
 * 构建完再写回，形成闭环。否则每期都只有新生成的一批，历史战绩全丢，
 * 开奖邮件也读不到对应批次 → 战绩模块被静默跳过。
 */
async function loadPredictions(workspace) {
  const remote = await githubApi('data/predictions.json');
  const file = path.join(workspace, 'data', 'predictions.json');
  if (remote.status === 200 && remote.data?.content) {
    const text = Buffer.from(remote.data.content, 'base64').toString('utf8');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, 'utf8');
    let count = 0;
    try {
      count = (JSON.parse(text)?.batches || []).length;
    } catch {
      /* 存档损坏也照常交给 server 兜底重建 */
    }
    log(`已载入预测存档：${count} 个批次`);
    return { status: remote.status, sha: remote.data?.sha, text };
  }
  // GitHub 还没有存档（首次部署）：保留打包进 workspace 的种子存档，
  // 里面带着上一批 pending 号码，让 server 能立刻结算并写回 GitHub。
  let seeded = false;
  try {
    const seed = JSON.parse(await fs.readFile(file, 'utf8'));
    seeded = Array.isArray(seed?.batches) && seed.batches.length > 0;
  } catch {
    /* 没有种子就交给 server 从空存档开始 */
  }
  log(seeded ? 'GitHub 无存档，使用打包的种子存档' : 'GitHub 无存档且无种子，server 从空存档开始');
  return { status: remote.status, sha: undefined };
}

async function savePredictions(workspace, remote, result) {
  const file = path.join(workspace, 'data', 'predictions.json');
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    result.predictionsSaved = false;
    return;
  }
  let batches = [];
  try {
    batches = JSON.parse(text)?.batches || [];
  } catch {
    result.predictionsSaved = false;
    return;
  }
  if (!Array.isArray(batches) || !batches.length) {
    result.predictionsSaved = false;
    return;
  }
  const latestTarget = batches[0]?.targetIssue || '';
  await githubApi('data/predictions.json', {
    method: 'PUT',
    body: {
      message: `chore: 云端更新预测存档 ${latestTarget}`,
      content: Buffer.from(text).toString('base64'),
      branch: BRANCH,
      sha: remote.status === 200 ? remote.sha : undefined,
    },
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
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error(`生成邮件失败：${stderr.slice(-500)}`));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error(`解析邮件失败：${e.message}`)); }
    });
  });
}

/** 云端直发：先开奖结果，再下期预测（顺序铁律） */
async function sendCloudEmails(githubApi, workspace, result) {
  if (process.env.SKIP_EMAIL === '1') {
    log('SKIP_EMAIL=1，跳过云端邮件');
    return;
  }
  try {
    const messages = await buildMessages(workspace);
    result.emails = {};
    const { access, aliasId } = await getAccessToken(githubApi);
    // 1) 开奖结果
    if (messages.result?.html) {
      result.emails.result = await sendSafe(access, aliasId, {
        subject: messages.result.title,
        html: messages.result.html,
      });
    }
    // 2) 下期预测（必须在开奖结果之后）
    if (messages.prediction?.html) {
      result.emails.prediction = await sendSafe(access, aliasId, {
        subject: messages.prediction.title,
        html: messages.prediction.html,
      });
    }
  } catch (error) {
    log('邮件环节异常：', error.message);
    result.emails = { error: error.message };
  }
}

// 每次运行留痕：验证 GitHub 写权限，也方便排查云端任务是否按时执行。
async function writeRunRecord(bundle, result = {}) {
  const pathname = 'data/cloud-last-run.json';
  const current = await githubApi(pathname);
  const content = JSON.stringify(
    {
      lastRunAt: new Date().toISOString(),
      status: 'ok',
      issue: bundle.latestIssue,
      draws: bundle.draws.length,
      pushed: !!result.pushed,
      emails: result.emails || null,
      source: 'cloudbase-dlt-refresh',
    },
    null,
    2,
  );
  await githubApi(pathname, {
    method: 'PUT',
    body: {
      message: `chore: 云端刷新运行记录 ${bundle.latestIssue}`,
      content: Buffer.from(content).toString('base64'),
      branch: BRANCH,
      sha: current.status === 200 ? current.data?.sha : undefined,
    },
  });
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
    if (prior?.lastRunAt && beijingDay(prior.lastRunAt) === today) {
      shouldAlert = false; // 当天已有记录（此前成功或已告警过）
    }
    const content = JSON.stringify(
      {
        lastRunAt: new Date().toISOString(),
        status: 'error',
        error: String(error?.message || error).slice(0, 600),
        alerted: shouldAlert,
        source: 'cloudbase-dlt-refresh',
      },
      null,
      2,
    );
    await githubApi(pathname, {
      method: 'PUT',
      body: {
        message: 'chore: 云端刷新失败记录',
        content: Buffer.from(content).toString('base64'),
        branch: BRANCH,
        sha: current.status === 200 ? current.data?.sha : undefined,
      },
    });
  } catch (recordError) {
    log('失败记录写入失败：', recordError.message);
  }
  return shouldAlert;
}

/** 失败告警邮件（纯文本 HTML，不依赖开奖快照） */
async function sendFailureAlert(error) {
  if (process.env.SKIP_EMAIL === '1') return;
  try {
    const { access, aliasId } = await getAccessToken(githubApi);
    const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    const html = `<div style="font-family:sans-serif;line-height:1.7;color:#222">
      <h2 style="color:#b91c1c">大乐透开奖推送失败</h2>
      <p>时间：${time}</p>
      <p>原因：${String(error?.message || error).slice(0, 500)}</p>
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
  try {
    // 显式发信入口：验证/补发邮件，不改数据。
    // 但仍需载入预测存档，否则 build 出的快照没有历史批次，邮件战绩为空。
    if (event.sendEmailNow === true) {
      const { workspace, predRemote } = await prepareAndBuild(2, null);
      const result = { code: 0, action: 'sendEmailNow' };
      // 补发不改数据，但构建过程可能结算了批次，把结算结果写回以免下期又丢。
      await savePredictions(workspace, predRemote, result);
      await sendCloudEmails(githubApi, workspace, result);
      result.elapsedMs = Date.now() - startedAt;
      return result;
    }

    log('开始云端刷新');
    const current = await githubApi(`data/offline.json?ref=${BRANCH}`);
    let previous = null;
    if (current.status === 200 && current.data?.content) {
      try {
        previous = JSON.parse(
          Buffer.from(current.data.content, 'base64').toString('utf8'),
        );
      } catch {
        previous = null;
      }
    }
    const { workspace, predRemote, bundle } = await prepareAndBuild(2, previous);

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

    if (previous && drawSignature(previous) === drawSignature(bundle)) {
      log(`期号 ${bundle.latestIssue} 与线上一致，跳过提交`);
      result.message = '无新开奖';
      const predFile = path.join(workspace, 'data', 'predictions.json');
      let localPredText = null;
      try {
        localPredText = await fs.readFile(predFile, 'utf8');
      } catch {
        localPredText = null;
      }
      // 重试窗口/重复触发：快照与预测存档都没变化时不做任何 GitHub 写入，避免刷提交
      if (!localPredText || !predRemote?.text || localPredText !== predRemote.text) {
        await savePredictions(workspace, predRemote, result);
        await writeRunRecordSafe(bundle, result);
      } else {
        result.skippedWrites = true;
      }
      result.elapsedMs = Date.now() - startedAt;
      return result;
    }

    const pushed = await githubApi('data/offline.json', {
      method: 'PUT',
      body: {
        message: `data: 云端刷新开奖快照 ${bundle.latestIssue}`,
        content: Buffer.from(JSON.stringify(bundle)).toString('base64'),
        branch: BRANCH,
        sha: current.status === 200 ? current.data?.sha : undefined,
      },
    });
    result.pushed = true;
    result.commit = pushed.data?.commit?.sha?.slice(0, 7) || null;
    result.message = '已推送到 GitHub';
    await savePredictions(workspace, predRemote, result);

    // 有新开奖才发邮件：先开奖结果，再下期预测
    await sendCloudEmails(githubApi, workspace, result);
    await writeRunRecordSafe(bundle, result);

    result.elapsedMs = Date.now() - startedAt;
    log(`完成：${bundle.latestIssue} 期，提交 ${result.commit}`);
    return result;
  } catch (error) {
    log('失败：', error.message);
    const shouldAlert = await writeFailureRecord(error);
    if (shouldAlert) await sendFailureAlert(error);
    return {
      code: -1,
      message: error.message,
      elapsedMs: Date.now() - startedAt,
    };
  }
};
