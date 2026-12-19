#!/bin/bash
cd "$(dirname "$0")" || exit 1
PORT=8787
URL="http://127.0.0.1:$PORT/"
echo "正在停止旧服务 ..."
# 只关闭当前项目的 Node 服务，其他项目占用端口时保留原进程。
ROOT=$(pwd -P)
is_project_server() {
  local pid="$1" cwd command
  cwd=$(lsof -a -d cwd -p "$pid" -Fn 2>/dev/null | sed -n 's/^n//p')
  command=$(ps -p "$pid" -o command=)
  [ "$cwd" = "$ROOT" ] && [[ "$command" =~ (^|/)node[[:space:]]+(\./)?server\.mjs([[:space:]]|$) ]]
}
for pid in $(lsof -nP -tiTCP:$PORT -sTCP:LISTEN); do
  if ! is_project_server "$pid"; then
    echo "端口 $PORT 被其他服务占用（PID $pid），已取消重启。"
    exit 1
  fi
  kill -TERM "$pid" || exit 1
done
for i in 1 2 3 4 5; do
  lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1 || break
  sleep 1
done
if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "端口尚未释放，已取消重启。"
  exit 1
fi
echo "正在启动新版服务 ..."
nohup node server.mjs >/tmp/dlt-8787.log 2>&1 &
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "${URL}api/health" >/dev/null 2>&1; then
    echo "重启成功：$URL"
    curl -fsS "${URL}api/health"; echo ""
    open "$URL"
    sleep 2
    exit 0
  fi
  sleep 1
done
echo "启动失败，请查看 /tmp/dlt-8787.log"
tail -50 /tmp/dlt-8787.log
read -r -p "按回车键关闭窗口..." _
exit 1
