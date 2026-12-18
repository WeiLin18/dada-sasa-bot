#!/usr/bin/env bash
# 本機定期掃描：豊島（擋 GitHub 的 IP）和港區（登入頁有 reCAPTCHA）。
# 每個整點和 :30 各掃一輪，一直跑到按 Ctrl+C。用法：pnpm local:scan
#
# - 豊島不用登入，每輪各開一次無頭瀏覽器。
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

toshima_loop &
TOSHIMA_PID=$!
trap 'kill "$TOSHIMA_PID" 2>/dev/null' EXIT INT TERM

MINATO_MANUAL=1 MINATO_LOOP=1 pnpm exec playwright test src/check.minato.spec.ts \
  --reporter=list --output=e2e-result/local-minato
notify "港區掃描已停止，需要重新執行 pnpm local:scan"
