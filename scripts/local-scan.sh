#!/usr/bin/env bash
# 本機定期掃描：豊島（擋 GitHub 的 IP）和港區（登入頁有 reCAPTCHA）。
# 每個整點和 :30 各掃一輪，一直跑到按 Ctrl+C。用法：pnpm local:scan
#
# - 豊島不用登入，每輪在同一個 Chrome 另開分頁掃，掃完關掉。
# - 港區要你在跳出來的視窗登入一次；之後同一個視窗每輪接著掃，不要關。
#   登入失效時會跳 macOS 通知，到視窗重新登入就好。
set -u
cd "$(dirname "$0")/.."

INTERVAL=${LOCAL_SCAN_INTERVAL:-1800} # 秒；預設 30 分鐘，測試時可調小

notify() {
  echo "[通知] $1"
  osascript -e "display notification \"$1\" with title \"本機掃描\"" >/dev/null 2>&1 || true
}

toshima_loop() {
  local first=1
  while true; do
    if [ "$first" -eq 0 ]; then
      local now wait
      now=$(date +%s)
      wait=$((INTERVAL - now % INTERVAL))
      echo "[豊島] 下一輪 $(date -r $((now + wait)) +%H:%M:%S)"
      sleep "$wait"
    fi
    first=0
    echo "[豊島] 開始掃描 $(date +%H:%M:%S)"
    pnpm exec playwright test src/check.toshima.spec.ts --reporter=line \
      --output=e2e-result/local-toshima || notify "豊島這輪失敗，看終端機輸出"
  done
}

# 港區和豊島都用你自己的 Chrome：自動化出來的 Chromium 在 reCAPTCHA 常被要求做圖片驗證。
# 用獨立的 profile 資料夾開（Chrome 不允許對預設 profile 開偵錯埠），登入狀態留在
# 這個 profile，程式重開不用重登。設 MINATO_BROWSER=playwright 可改回內建 Chromium。
CHROME_APP="/Applications/Google Chrome.app"
CHROME_PORT=${MINATO_CDP_PORT:-9222}
CHROME_PROFILE=${MINATO_CHROME_PROFILE:-$HOME/.dada-sasa-chrome}
if [ "${MINATO_BROWSER:-chrome}" = "chrome" ] && [ -d "$CHROME_APP" ]; then
  if ! curl -s -m 2 "http://127.0.0.1:$CHROME_PORT/json/version" >/dev/null; then
    echo "[港區] 開啟 Chrome（獨立 profile：${CHROME_PROFILE}）"
    open -na "Google Chrome" --args \
      --remote-debugging-port="$CHROME_PORT" --remote-debugging-address=127.0.0.1 \
      --user-data-dir="$CHROME_PROFILE" --no-first-run --no-default-browser-check
    for _ in $(seq 1 30); do
      curl -s -m 2 "http://127.0.0.1:$CHROME_PORT/json/version" >/dev/null && break
      sleep 1
    done
  fi
  export MINATO_CDP_URL="http://127.0.0.1:$CHROME_PORT"
  export TOSHIMA_CDP_URL="$MINATO_CDP_URL"
fi

toshima_loop &
TOSHIMA_PID=$!
trap 'kill "$TOSHIMA_PID" 2>/dev/null' EXIT INT TERM

MINATO_MANUAL=1 MINATO_LOOP=1 pnpm exec playwright test src/check.minato.spec.ts \
  --reporter=list --output=e2e-result/local-minato
notify "港區掃描已停止，需要重新執行 pnpm local:scan"
