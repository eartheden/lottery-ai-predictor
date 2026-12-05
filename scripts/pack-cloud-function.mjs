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

console.log(`已打包云函数源码到 ${APP_DIR}`);
