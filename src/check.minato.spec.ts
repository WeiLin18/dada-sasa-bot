import { execFile } from "node:child_process";
import type { Page } from "@playwright/test";
import { chromium, test } from "@playwright/test";
import { sendLineFlexMessage } from "../src/sendLineMessage";
import { config, isNightBlackout, getAllExcludedDates } from "../src/config";

let page: Page;

const MINATO_URL = "https://web101.rsv.ws-scs.jp/web/";

// 本機手動登入模式（MINATO_MANUAL=1，見 package.json 的 minato:manual）。
// 開一個有畫面的瀏覽器，由人自己輸入帳密、通過 reCAPTCHA；程式不碰登入表單，
// 登入後在同一個頁面接著掃。不能關掉重開或重新 goto 入口，那樣登入狀態會被清掉。
const MANUAL = process.env.MINATO_MANUAL === "1";
const MANUAL_LOGIN_MINUTES = 15;
// 長時間模式（MINATO_LOOP=1，見 pnpm local:scan）：登入一次後，每個整點和 :30 掃一輪，
// 一直掃到程式被關掉。登入失效時跳出 macOS 通知，等你在視窗重新登入。
const LOOP = MANUAL && process.env.MINATO_LOOP === "1";
const LOOP_INTERVAL_MINUTES = 30;
// 港區登入閒置十幾分鐘就會失效（2026-12-18 實測：5 分鐘還有效，18 分鐘已失效）。
// 長時間模式在兩輪之間每隔這麼多分鐘點一下站內的「ホーム」，並記錄登入是否還在，
// 用來確認「閒置」是不是失效原因。0 = 不做。
const KEEPALIVE_MINUTES = Number(process.env.MINATO_KEEPALIVE_MINUTES ?? 5);
let loggedInAt = Date.now();
// 掃完後依序閒置這麼多分鐘再檢查一次登入狀態，用來量 session 能撐多久。例："5,10,20"
const PROBE_MINUTES = (process.env.MINATO_PROBE ?? "")
  .split(",")
  .map(Number)
  .filter((minutes) => minutes > 0);

// 接上你自己開的 Chrome（MINATO_CDP_URL=http://127.0.0.1:9222）。
// 自動化出來的 Chromium 在 reCAPTCHA 那邊常被要求做圖片驗證；你平常的 Chrome 通常不會。
// 登入仍由你自己在那個 Chrome 完成，程式只在登入後接手，登入狀態也留在那個 Chrome，
// 所以程式重開不用重新登入。
const CDP_URL = MANUAL ? process.env.MINATO_CDP_URL : undefined;

if (MANUAL) {
  // trace 會把手動輸入的密碼錄進去，這個模式一律關掉
  test.use({
    trace: "off",
    video: "off",
    screenshot: "only-on-failure",
    actionTimeout: 30_000,
  });
}

// どこで：芝浦港南地区(すべて)。一次把地區內所有館撈回來，再用下面的清單過濾，
// 比一個館一個館搜尋省很多請求。
const AREA_CODE = "4000_0";
// 何をする：バドミントン（會自動把設施收斂到羽球可用的場地）
const PURPOSE_BADMINTON = "2010_2010040";

// 港区スポーツセンター 要掃的場地（アリーナ全面 與 競技場２（１コート〜）不掃）
const SPORTS_CENTER = "スポーツセンター";
const SPORTS_CENTER_FACILITIES = [
  "アリーナ半面Ａ",
  "アリーナ半面Ｂ",
  "サブアリーナ全面",
  "競技場２全面",
  "競技場２（２コートＡ）",
  "競技場２（２コートＢ）",
];

// 學校：體育館全部都掃（港南小学校 / 港南中学校 不掃）
const SCHOOLS = ["芝浦小学校", "芝浜小学校", "お台場学園港陽小・中学校"];
const SCHOOL_FACILITY_KEYWORD = "体育館";

// 平日要能打到 20:00：時段必須「涵蓋」20:00（start <= 20:00 < end）
const WEEKDAY_TARGET_MINUTES = 20 * 60;

// 用 1 個月為單位往後掃。
// 實測這個帳號的受付期間約是 today+5 ～ today+61（例：2026/08/18 當下是 08/23～10/18），
// 兩輪（today ～ today+62）就完整覆蓋，第三輪必定全部是「受付期間外」。
// 注意：未登入時網站會顯示更遠的日期，但那些是這個帳號訂不到的。
const ROUNDS = 2;
const ROUND_DAYS = 31;
// 日付順 清單一次只給一頁，最多按這麼多次「さらに表示」
const MAX_MORE_CLICKS = 30;

// 真的沒有空位時網站顯示的文字
const NO_RESULT_TEXT = "該当する空き施設が見つかりませんでした";

// 兩種搜尋條件。曜日 用系統自己的「祝日」選項，這樣日本國定假日由伺服器判斷，
// 不用自己維護假日表（例如 2026/11/03 文化の日 是週二，也會被歸到這組）。
const SEARCH_MODES = [
  {
    label: "週末・祝日（全時段）",
    dayOfWeek: ["saturday", "sunday", "holiday"],
    timezone: ["allday"],
    wholeDay: true,
  },
  {
    label: "平日（夜間）",
    dayOfWeek: ["monday", "tuesday", "wednesday", "thursday", "friday"],
    timezone: ["evening"],
    wholeDay: false,
  },
];

// 日付順 清單上的一列
interface SlotRow {
  date: string; // YYYY/MM/DD
  mansion: string; // 館，例：スポーツセンター
  facility: string; // 施設，例：アリーナ半面Ａ
  start: string; // HH:MM
  end: string; // HH:MM
}

// 加上「這列是從哪一組搜尋條件來的」
interface CollectedRow extends SlotRow {
  wholeDay: boolean; // true = 週末・祝日那組，全天都算符合
}

const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

const toMinutes = (time: string): number => {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
};

const weekdayOf = (date: string): string => {
  const [year, month, day] = date.split("/").map(Number);
  return WEEKDAY_LABELS[new Date(year, month - 1, day).getDay()];
};

// 確認目前仍是登入狀態。
// 未登入時網站照樣會給結果，但那是「公開空況」，包含這個帳號根本申請不到的日期，
// 所以 session 一掉就必須整個中止，不能默默拿錯的資料去發通知。
const assertLoggedIn = async (where: string): Promise<void> => {
  const logoutCount = await page.getByText("ログアウト", { exact: true }).count();
  if (logoutCount === 0) {
    throw new Error(
      `session 已遺失（${where}，URL: ${page.url()}）。未登入的結果會包含訂不到的時段，中止`
    );
  }
};

// 等使用者自己登入。連續兩次判定成功才算，避免把換頁途中的空白頁當成已登入。
const waitForManualLogin = async (): Promise<void> => {
  // 沿用的分頁已經是登入狀態就直接用，不能再 goto 入口
  if (
    (await page.getByText("ログアウト", { exact: true }).count().catch(() => 0)) > 0
  ) {
    console.log("港區 - 沿用已登入的分頁");
    loggedInAt = Date.now();
    return;
  }
  await page.goto(MINATO_URL);
  await page.locator("#btn-login").click();
  console.log(`請在瀏覽器視窗登入港區（最多等 ${MANUAL_LOGIN_MINUTES} 分鐘）`);

  const deadline = Date.now() + MANUAL_LOGIN_MINUTES * 60_000;
  let hits = 0;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const logoutCount = await page
      .getByText("ログアウト", { exact: true })
      .count()
      .catch(() => 0);
    hits = logoutCount > 0 ? hits + 1 : 0;
    if (hits >= 2) {
      console.log("港區 - 手動登入成功");
      loggedInAt = Date.now();
      return;
    }
  }
  throw new Error(`等了 ${MANUAL_LOGIN_MINUTES} 分鐘沒有偵測到登入（URL: ${page.url()}）`);
};

// 只在本機用。不發到 LINE 群組，免得把「要重新登入」這種私事傳給全群。
const notifyMac = (message: string): void => {
  console.log(`[通知] ${message}`);
  execFile(
    "osascript",
    ["-e", `display notification ${JSON.stringify(message)} with title "港區掃描"`],
    () => undefined
  );
};

// 睡到下一個 :00 或 :30（對齊時鐘，掃描花多久都不影響）
const sleepToNextSlot = async (): Promise<void> => {
  const step = LOOP_INTERVAL_MINUTES * 60_000;
  const waitMs = step - (Date.now() % step);
  console.log(
    `港區 - 下一輪 ${new Date(Date.now() + waitMs).toLocaleTimeString("ja-JP", {
      timeZone: "Asia/Tokyo",
    })}（JST）`
  );
  const until = Date.now() + waitMs;
  const keepaliveMs = KEEPALIVE_MINUTES * 60_000;
  while (Date.now() < until) {
    const remaining = until - Date.now();
    if (keepaliveMs <= 0 || remaining <= keepaliveMs) {
      await page.waitForTimeout(remaining);
      return;
    }
    await page.waitForTimeout(keepaliveMs);
    if (!(await keepalive())) return; // 失效了，不用等到下個整點，直接進下一輪走重新登入
  }
};

// 點站內的「ホーム」（不能 goto 入口，那會清掉登入），確認登入還在
const keepalive = async (): Promise<boolean> => {
  const alive = await goHome()
    .then(() =>
      page.getByText("ログアウト", { exact: true }).count().then((count) => count > 0)
    )
    .catch(() => false);
  const minutes = Math.round((Date.now() - loggedInAt) / 60_000);
  console.log(
    alive
      ? `港區 - keepalive 登入仍有效（登入後 ${minutes} 分鐘）`
      : `港區 - keepalive 發現登入已失效（登入後 ${minutes} 分鐘，上次確認有效在 ${KEEPALIVE_MINUTES} 分鐘內）`
  );
  return alive;
};

// 閒置後確認登入狀態，印出 session 至少撐了多久
const probeSession = async (): Promise<void> => {
  for (const minutes of PROBE_MINUTES) {
    console.log(`閒置 ${minutes} 分鐘後檢查登入狀態…`);
    await page.waitForTimeout(minutes * 60_000);
    const alive = await goHome()
      .then(() => assertLoggedIn(`閒置 ${minutes} 分鐘後`))
      .then(() => true)
      .catch((error: Error) => {
        console.log(error.message.split("\n")[0]);
        return false;
      });
    console.log(`session 閒置 ${minutes} 分鐘：${alive ? "仍有效" : "已失效"}`);
    if (!alive) return;
  }
};

// 回首頁一定要用站內連結。直接 page.goto() 打入口網址會讓網站發新的 session，
// 登入狀態會被丟掉（而且畫面看起來一切正常，只是結果變成公開空況）。
const goHome = async (): Promise<void> => {
  await page.getByText("ホーム", { exact: true }).first().click();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(2500);
};

// 只留下要掃的館 × 場地
const isWantedFacility = (mansion: string, facility: string): boolean => {
  if (mansion === SPORTS_CENTER)
    return SPORTS_CENTER_FACILITIES.includes(facility);
  if (SCHOOLS.includes(mansion))
    return facility.includes(SCHOOL_FACILITY_KEYWORD);
  return false;
};

test("查詢港區設施的平日晚上與週末可用性", async ({ browser }) => {
  // 2026-12-08 起登入頁掛上 reCAPTCHA，自動登入做不到，整支先停。
  // 網站拿掉驗證後把這行刪掉即可，下面的 reCAPTCHA 偵測會接手把關。
  // 本機可用 MINATO_MANUAL=1 由人登入後再掃。
  test.skip(!MANUAL, "港區登入頁有 reCAPTCHA，無法自動登入，整支先停用");
  test.skip(isNightBlackout(), "日本時間 01:00-05:59 夜間黑名單時段，跳過測試");

  if (MANUAL) {
    const probeTotal = PROBE_MINUTES.reduce((sum, minutes) => sum + minutes, 0);
    test.setTimeout(
      LOOP ? 0 : (MANUAL_LOGIN_MINUTES + 15 + probeTotal) * 60_000
    );
  }

  if (CDP_URL) {
    const chrome = await chromium.connectOverCDP(CDP_URL).catch((error: Error) => {
      throw new Error(
        `連不上 Chrome（${CDP_URL}）。請用 pnpm local:scan 啟動，或先照 README 開 Chrome：${error.message.split("\n")[0]}`
      );
    });
    // 用它原本的視窗環境開新分頁，不要另開 context，登入 cookie 才會在
    const context = chrome.contexts()[0] ?? (await chrome.newContext());
    // 這個 Chrome 之前已經登入過的話，沿用那個分頁，不要重開入口網址（會清掉登入）
    page =
      context.pages().find((p) => p.url().includes("web101.rsv.ws-scs.jp")) ??
      (await context.newPage());
  } else if (MANUAL) {
    page = await (await chromium.launch({ headless: false })).newPage();
  } else {
    page = await browser.newPage();
  }

  // 必須登入。未登入時網站給的是公開空況，會包含這個帳號還不能申請的日期
  // （受付期間是綁帳號的），登入後看到的才是實際訂得到的。
  await test.step("登入", async () => {
    if (MANUAL) return waitForManualLogin();

    if (!config.minatoId || !config.minatoPassword) {
      throw new Error(
        "缺少 MINATO_ID / MINATO_PASSWORD，未登入的查詢結果會包含訂不到的時段，中止"
      );
    }

    await page.goto(MINATO_URL);
    await page.waitForLoadState("domcontentloaded");
    await page.locator("#btn-login").click();
    await page.waitForLoadState("domcontentloaded");

    // 2026-12-08 起登入頁掛上 Google reCAPTCHA（「チェックを入れてから『ログイン』
    // ボタンをクリックしてください」那個勾選框）。那是機器人驗證，不能也不該用程式繞過，
    // 所以偵測到就直接中止，不要再送帳密、也不要等到 test timeout。
    const hasRecaptcha =
      (await page.locator('script[src*="recaptcha"]').count()) > 0 ||
      (await page.locator(".g-recaptcha, iframe[src*=\"recaptcha\"]").count()) > 0;
    if (hasRecaptcha) {
      throw new Error(
        `港區登入頁有 reCAPTCHA，無法自動登入（URL: ${page.url()}）。` +
          "這不是帳密問題，程式無法處理；要掃港區得改用人工登入後的 session 或先停掉這支。"
      );
    }

    await page.locator("#userId").fill(config.minatoId);
    await page.locator("#password").fill(config.minatoPassword);
    await page.locator("#btn-go").click();
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(2500);

    // 用兩個獨立訊號判斷，只要其中一個成立就算登入成功：
    //   1. 出現「ログアウト」。實測未登入時三個頁面的 HTML 都完全沒有這個字，
    //      所以用 count 而不是 isVisible —— 版面可能有手機／桌機兩份，其中一份是隱藏的
    //   2. 原本到處都在的登入按鈕不見了
    const logoutCount = await page.getByText("ログアウト", { exact: true }).count();
    const loginStillVisible = await page
      .locator("#btn-login")
      .isVisible()
      .catch(() => false);

    if (logoutCount === 0 && loginStillVisible) {
      // 找不到提示元素時不能無限等（沒設 actionTimeout 會一路等到 test timeout）
      const notice = await page
        .locator(".alert, .error, .errmsg")
        .first()
        .innerText({ timeout: 3000 })
        .catch(() => "");
      throw new Error(
        `登入失敗，請確認 MINATO_ID / MINATO_PASSWORD（URL: ${page.url()}${
          notice ? ` / 畫面訊息: ${notice.replace(/\s+/g, " ").slice(0, 120)}` : ""
        }）`
      );
    }
    console.log(
      `港區 - 登入成功（ログアウト x${logoutCount}, 登入鈕仍可見=${loginStillVisible}）`
    );
  });

  const scanOnce = async (): Promise<void> => {
    const allRows: CollectedRow[] = [];
    const seen = new Set<string>();

    for (const mode of SEARCH_MODES) {
      for (let round = 0; round < ROUNDS; round++) {
        const startDate = new Date();
        startDate.setDate(startDate.getDate() + round * ROUND_DAYS);
        // 用本地日期組字串，不要用 toISOString（會先轉 UTC，在日本時間跑會少一天）
        const startDateValue = [
          startDate.getFullYear(),
          String(startDate.getMonth() + 1).padStart(2, "0"),
          String(startDate.getDate()).padStart(2, "0"),
        ].join("-"); // YYYY-MM-DD

        await test.step(`${mode.label} 第 ${
          round + 1
        } 輪（${startDateValue}）`, async () => {
          const rows = await searchDailyList(mode, startDateValue);
          console.log(`[${mode.label} R${round + 1}] 取得 ${rows.length} 列`);

          for (const row of rows) {
            // 兩組搜尋在國定假日會重疊（祝日同時也是某個平日），不同輪次邊界也會重疊
            const key = `${row.date}|${row.mansion}|${row.facility}|${row.start}|${row.end}`;
            if (seen.has(key)) continue;
            seen.add(key);
            allRows.push({ ...row, wholeDay: mode.wholeDay });
          }
        });
      }
    }

    // 套用條件：週末・祝日全天都要，平日只要能打到 20:00 的
    const contents: string[] = [];

    await test.step("篩選符合條件的時段", async () => {
      const excludedDates = getAllExcludedDates();

      for (const row of allRows) {
        if (!isWantedFacility(row.mansion, row.facility)) continue;

        if (excludedDates.includes(row.date)) {
          console.log(`跳過排除日期: ${row.date}`);
          continue;
        }

        if (!row.wholeDay) {
          // 平日：時段必須涵蓋 20:00
          const covers20 =
            toMinutes(row.start) <= WEEKDAY_TARGET_MINUTES &&
            toMinutes(row.end) > WEEKDAY_TARGET_MINUTES;
          if (!covers20) continue;
        }

        const [, month, day] = row.date.split("/");
        const line = `${row.mansion} ${row.facility} ${month}/${day}(${weekdayOf(
          row.date
        )}): ${row.start}～${row.end}`;
        contents.push(line);
        console.log(`找到可用時段: ${line}`);
      }
    });

    await test.step("發送通知", async () => {
      console.log(`港區 - 共找到 ${contents.length} 筆符合條件的時段`);

      if (contents.length === 0) {
        console.log("港區 - 未找到符合條件的時段");
        return;
      }

      const title = "🏸 港區平日晚上 & 假日時段釋出🔥";
      const buttonUrl = MINATO_URL;
      const buttonLabel = "予約サイトへ";

      const filteredContents = contents.filter((item) => item !== "");
      await sendLineFlexMessage(title, filteredContents, buttonUrl, buttonLabel);
      console.log("LINE notification sent successfully");
    });
  };

  if (!LOOP) {
    await scanOnce();
  } else {
    // 長時間模式：每輪獨立 try/catch，一輪失敗不會讓整支結束，
    // 否則你關掉視窗前都不會知道它已經停了。
    for (let round = 1; ; round++) {
      if (isNightBlackout()) {
        console.log("港區 - 夜間黑名單時段，這輪不掃");
      } else {
        try {
          console.log(`港區 - 第 ${round} 輪`);
          await scanOnce();
        } catch (error) {
          const message = (error as Error).message.split("\n")[0];
          console.log(`港區 - 這輪失敗：${message}`);
          if (message.includes("session 已遺失")) {
            notifyMac("港區登入已失效，請在瀏覽器視窗重新登入");
            try {
              await waitForManualLogin();
              continue; // 登入後馬上補掃，不等下一個 :30
            } catch {
              notifyMac(`${MANUAL_LOGIN_MINUTES} 分鐘內沒有重新登入，這輪放棄`);
            }
          } else {
            notifyMac(`港區這輪失敗：${message.slice(0, 80)}`);
          }
        }
      }
      await sleepToNextSlot();
    }
  }

  if (MANUAL) await test.step("量測 session 壽命", probeSession);
});

/**
 * 從首頁下條件搜尋，切到「日付順」分頁，把所有有空的時段列出來。
 * 日付順 只列出有空的時段，而且帶 data-starttime / data-endtime，比逐一解析空き状況表格快很多。
 */
async function searchDailyList(
  mode: (typeof SEARCH_MODES)[number],
  startDateValue: string
): Promise<SlotRow[]> {
  await goHome();
  await assertLoggedIn("搜尋前的首頁");
  await page.waitForSelector("#bname");
  await page.waitForTimeout(1200);

  // 「いつ」區塊預設是收起來的，收起時裡面的欄位點不到
  if (!(await page.locator("#days").isVisible())) {
    await page.locator("#collapse-when").click();
    await page.waitForTimeout(600);
  }

  // 網站會用 cookie 記住上一次的曜日／時間帯條件，先清掉再套自己的
  for (const name of ["dayofweek", "timezone"]) {
    const checkedIds = await page.evaluate(
      (inputName) =>
        [...document.querySelectorAll(`input[name=${inputName}]`)]
          .filter((input) => (input as HTMLInputElement).checked)
          .map((input) => (input as HTMLInputElement).id),
      name
    );
    for (const id of checkedIds) {
      await page.locator(`label[for="${id}"]`).click();
    }
  }

  // checkbox 本身被樣式蓋住，要點 label
  for (const id of [...mode.dayOfWeek, ...mode.timezone]) {
    await page.locator(`label[for="${id}"]`).click();
  }

  await page.selectOption("#days", String(ROUND_DAYS));
  await page.locator("#daystart").fill(startDateValue);
  await page.selectOption("#bname", AREA_CODE);
  await page.waitForTimeout(1500); // 選館之後才會載入施設清單
  await page.selectOption("#purpose", PURPOSE_BADMINTON);
  await page.waitForTimeout(400);

  await page.locator("#btn-go").click();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(3500);
  await assertLoggedIn("空き状況 結果頁");

  await page.getByText("日付順", { exact: true }).first().click();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(3000);
  await assertLoggedIn("日付順 清單頁");

  // 一頁一頁展開，直到「さらに表示」消失
  let clicks = 0;
  for (; clicks < MAX_MORE_CLICKS; clicks++) {
    const moreButton = page.locator("#unreserved-moreBtn");
    if (!(await moreButton.isVisible().catch(() => false))) break;
    await moreButton.click();
    await page.waitForTimeout(1500);
  }
  if (
    await page
      .locator("#unreserved-moreBtn")
      .isVisible()
      .catch(() => false)
  ) {
    console.log(
      `⚠️ [${mode.label} ${startDateValue}] 按了 ${clicks} 次「さらに表示」仍有未載入的資料，結果可能不完整`
    );
  }

  const rows = await page.evaluate(() =>
    [...document.querySelectorAll("tr[id]")]
      .filter((tr) => /^\d{8}_/.test(tr.id))
      .map((tr) => {
        // tr id 格式：YYYYMMDD_館コード_施設コード_時段_序號
        const raw = tr.id.slice(0, 8);
        const chart = tr.querySelector(".timezonechart") as HTMLElement | null;
        return {
          date: `${raw.slice(0, 4)}/${raw.slice(4, 6)}/${raw.slice(6, 8)}`,
          mansion:
            (tr.querySelector(".mansion") as HTMLElement)?.innerText.trim() ??
            "",
          facility:
            (tr.querySelector(".facility") as HTMLElement)?.innerText.trim() ??
            "",
          start: chart?.dataset.starttime ?? "",
          end: chart?.dataset.endtime ?? "",
        };
      })
      .filter((row) => row.start && row.end)
  );

  // 0 列時要看到網站自己說「沒有」才算數，否則可能是頁面改版或沒載完，不能當成沒空位
  if (rows.length === 0) {
    const saysEmpty = await page.getByText(NO_RESULT_TEXT).count();
    if (saysEmpty === 0) {
      throw new Error(
        `[${mode.label} ${startDateValue}] 抓到 0 列，但頁面沒有顯示「${NO_RESULT_TEXT}」，可能是頁面改版（URL: ${page.url()}）`
      );
    }
  }
  return rows;
}
