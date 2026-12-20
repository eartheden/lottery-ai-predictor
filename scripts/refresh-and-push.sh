#!/bin/bash
# 刷新开奖快照并推送到 GitHub，Pages 收到 push 后自动重新发布。
#
# 只在「该开奖了」才抓：快照里的 nextDrawAt 是官网给的下期开奖时间，
# 时间未到说明本期还没开奖，此时抓取只会白跑一趟并产生一次无意义的时间戳提交。
# 这样也能自动适配春节休市、临时挪期（官网会把 nextDrawAt 往后推）。
# 需要强制刷新（比如想重算预测/补数据）时加 --force。
set -e
cd "$(dirname "$0")/.."

FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=1 ;;
  esac
done

# ---------------------------------------------------------------- 开奖闸门
SKIP_FETCH=0
if [ "$FORCE" = "0" ]; then
  GATE=$(node -e '
    const fs = require("fs");
    let out = "RUN|";
    try {
      const d = JSON.parse(fs.readFileSync("data/offline.json", "utf8"));
      const t = Date.parse(d.nextDrawAt || "");
      if (Number.isFinite(t) && Date.now() < t) {
        const s = new Date(t).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai", hour12: false,
        });
        out = "SKIP|下期开奖 " + s + " 未到，本期无新开奖";
      }
    } catch (e) { /* 读不到快照就照常抓 */ }
    console.log(out);
  ')
  case "$GATE" in
    SKIP*)
      SKIP_FETCH=1
      echo "== ${GATE#SKIP|}"
      echo "== 跳过抓取、提交与通知（确需刷新请加 --force）"
      ;;
  esac
fi

if [ "$SKIP_FETCH" = "0" ]; then
  echo "== 抓取最新开奖"
  REQUIRE_LIVE=1 node scripts/build-static.mjs
fi

PUSH_STATUS="none"

push_main() {
  # 推送失败不终止流程：开奖结果照样发出去，本地提交留着下次补推
  if git push -q origin main; then
    PUSH_STATUS="ok"
    echo "== 已推送，等待 GitHub Pages 自动发布"
  else
    PUSH_STATUS="failed"
    echo "！推送失败（多为网络问题），提交已保存在本地，下次运行会自动补推"
  fi
}

if [ "$SKIP_FETCH" = "0" ]; then
  echo "== 提交快照"
  git add data/offline.json data/predictions.json
  # 快照与预测存档同步提交，保留其它暂存内容。
  if git diff --cached --quiet -- data/offline.json data/predictions.json; then
    echo "开奖数据没有变化，跳过提交"
  else
    git -c user.name="eartheden" -c user.email="eartheden@users.noreply.github.com" \
      commit -q -m "data: 刷新开奖快照 $(date +%F)" -- data/offline.json data/predictions.json
    echo "== 推送"
    push_main
  fi
fi

# 本次没有新快照时也要补推：上次推送失败留下的提交不会永远滞留
if [ "$PUSH_STATUS" = "none" ]; then
  AHEAD=$(git rev-list --count '@{u}..HEAD' 2>/dev/null || echo 0)
  if [ "$AHEAD" -gt 0 ] 2>/dev/null; then
    echo "== 补推此前滞留的 $AHEAD 个提交"
    push_main
  fi
fi

# ---------------------------------------------------------------- 通知
if [ "$SKIP_FETCH" = "1" ]; then
  # 没抓就没有新期号，不该产生新邮件；但待发队列可能残留，交给调用方检查
  echo "== 非开奖期，跳过邮件通知"
else
  echo "== 邮件通知"
  NOTIFY_STATUS="skipped"
  if [ "${SKIP_NOTIFY:-0}" = "1" ]; then
    echo "SKIP_NOTIFY=1，跳过邮件通知"
  else
    # 通知失败不中断抓取/推送成果，但用独立退出码 2 暴露出来，避免默默漏通知
    if node scripts/notify.mjs --push-status "$PUSH_STATUS"; then
      NOTIFY_STATUS="ok"
    else
      NOTIFY_STATUS="failed"
      echo "！邮件通知失败，详见上方日志"
    fi

    # 顺序铁律：开奖结果先发，下期预测后发。
    # 快照构建时临时后端已用 SKIP_NOTIFY=1 压住预测推送，这里按正确顺序补发；
    # 若开奖结果没发成，notify.mjs 自身也会拒绝发预测（防止再次倒序）。
    echo "== 推送下期预测"
    if node scripts/notify.mjs --prediction; then
      echo "== 下期预测通知处理完毕"
    else
      echo "！下期预测通知失败，不阻塞流程（预测已存档，页面可见）"
    fi
  fi

  if [ "$NOTIFY_STATUS" = "failed" ]; then
    exit 2
  fi
fi

if [ "$PUSH_STATUS" = "failed" ]; then
  exit 1
fi
