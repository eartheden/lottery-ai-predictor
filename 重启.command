#!/bin/bash
cd "$(dirname "$0")" || exit 1
PORT=8787
URL="http://127.0.0.1:$PORT/"
echo "正在停止旧服务 ..."
PIDS=$(lsof -tiTCP:$PORT -sTCP:LISTEN 2>/dev/null)
if [ -n "$PIDS" ]; then
  kill $PIDS 2>/dev/null
  for i in 1 2 3 4 5; do
    lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1 || break
    sleep 1
  done
  PIDS=$(lsof -tiTCP:$PORT -sTCP:LISTEN 2>/dev/null)
  [ -n "$PIDS" ] && kill -9 $PIDS 2>/dev/null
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
