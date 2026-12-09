#!/usr/bin/env node
/**
 * 把后端源码打包进云函数目录，避免改一次预测逻辑就复制一份代码。
 * 每次部署前跑：node scripts/pack-cloud-function.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'cloudfunctions', 'dlt-refresh', 'app');

const FILES = ['server.mjs', 'package.json'];
const DIRS = ['scripts', 'public'];

await fs.rm(APP_DIR, { recursive: true, force: true });
await fs.mkdir(APP_DIR, { recursive: true });

for (const name of FILES) {
  await fs.copyFile(path.join(ROOT, name), path.join(APP_DIR, name));
}
for (const name of DIRS) {
  await fs.cp(path.join(ROOT, name), path.join(APP_DIR, name), { recursive: true });
}

// 预测存档种子：GitHub 还没有 data/predictions.json 时，让首次云端构建
// 能结算上一批 pending 号码（否则历史战绩全丢、邮件不带战绩）。
// 之后每期都以 GitHub 上的存档为准，种子仅在首次生效。
const seedSrc = path.join(ROOT, 'data', 'predictions.json');
try {
  await fs.access(seedSrc);
  await fs.mkdir(path.join(APP_DIR, 'data'), { recursive: true });
  await fs.copyFile(seedSrc, path.join(APP_DIR, 'data', 'predictions.json'));
  console.log('已把 predictions.json 作为种子打包进 app/data/');
} catch {
  console.warn('本地没有 predictions.json，跳过种子打包');
}

console.log(`已打包云函数源码到 ${APP_DIR}`);
