# Tokyo Gym Availability Checker

A project that automatically checks Tokyo ward gymnasium reservation systems (Sumida, Taito, Shibuya, Minato, and Toshima) and sends Line notifications when slots become available.

## Features

- Uses Playwright to automate browser checks on each ward's gymnasium reservation website
- Detects "triangle (△)" or "circle (○)" symbols on the page, indicating available reservation slots
- Sends notifications through Line Messaging API when availability is found
- Can be automated to run periodically via GitHub Actions
- Can be run locally or scheduled

## Installation

This project uses pnpm as its package manager.

```bash
# Clone the repository
git clone <your-repo-url>
cd dada-sasa

# Install dependencies
pnpm install

# Install Playwright browsers
npx playwright install chromium
```

## Configuration

1. Create a `.env` file with the required information:

```bash
cp .env.example .env
```

2. Edit the `.env` file with your details:

```
# Line Messaging API credentials
BOT_POTTER_LINE_CHANNEL_ACCESS_TOKEN=your_token_here
LINE_USER_ID=your_user_id_here

# Sumida Gym login credentials
USER_ID=your_gym_user_id
PASSWORD=your_gym_password
```

3. If using GitHub Actions, add the following secrets in your repository's Settings > Secrets and variables > Actions:
   - `BOT_POTTER_LINE_CHANNEL_ACCESS_TOKEN`: Your LINE messaging API token
   - `LINE_USER_ID`: Your LINE user ID
   - `BOT_POTTER_LINE_GROUP_ID`: Your LINE group ID
   - `USER_ID`: Your gym system user ID
   - `PASSWORD`: Your gym system password

## Excluded Dates (dates you don't want notifications for)

Dates to skip are listed in [`excluded-dates.txt`](excluded-dates.txt) at the repo root, one per line in `YYYY/MM/DD` format. Blank lines and lines starting with `#` are ignored. Invalid lines are logged as warnings and skipped; they never fail the run. The `EXCLUDED_DATES` GitHub Actions secret is **no longer used** and can be deleted.

The file is read on every run, so a commit to `main` takes effect on the next scheduled check. The Sumida workflow re-reads it before each of its rounds. Dates before today (Japan time) are ignored by the scanner and removed from the file the next time someone edits the list from LINE. The current list is also shown at the bottom of each LINE notification.

### Editing from the GitHub mobile app

1. Open the repository in the GitHub app and tap **Code**.
2. Tap `excluded-dates.txt`.
3. Tap the **pencil (Edit)** icon in the top-right corner.
4. Add or remove lines (one `YYYY/MM/DD` per line).
5. Tap **Commit changes**, keep the target branch as `main`, and confirm.

## Usage

### GitHub Actions

The project includes a GitHub Actions workflow configuration that runs the checks on a schedule. You can also manually trigger the workflow from the GitHub interface.

#### Check schedule

`.github/workflows/check-availability.yml` runs a single job (`pnpm test`, i.e. every spec) at `:00` and `:40` of each hour, covering JST 06:00-00:59 — about 28 runs a day. `isNightBlackout()` in `src/config.ts` skips every ward during JST 01:00-05:59, in case a scheduled run is delayed into the small hours.

#### When a ward's site is unreachable

Since 2026-11-09 the Toshima site (`www2.pf489.com`) refuses TCP connections from GitHub Actions IP ranges. The Toshima spec therefore wraps its first `page.goto()`: on a connection-level failure it logs the reason and marks itself skipped instead of failing the job. The classifier is `isNavigationConnectionError()` in `src/config.ts` and it is deliberately narrow — certificate errors, HTTP errors, parse failures, missing elements and mid-flow timeouts all still fail as before.

### Minato (local, manual login)

Since 2026-12-08 the Minato login page has a reCAPTCHA, so the Minato spec is skipped on GitHub Actions. To check Minato, run it on your own machine:

```bash
pnpm minato:manual
```

A browser window opens on the login page. Log in yourself, including the reCAPTCHA; the program never touches the login form. Once "ログアウト" appears, the scan continues in the same window (about 1 minute) and sends a LINE message if it finds slots. Do not close or click the window while it runs. You have 15 minutes to log in.

- Trace and video are off in this mode, because they would record what you type. A failure screenshot may still show the login page; `e2e-result/` is git-ignored.
- `MINATO_PROBE=5,10,20 pnpm minato:manual` also checks, after the scan, whether the login is still valid after each idle period. On 2026-12-17 it was still valid after 5 minutes; longer periods were not measured.
- If a search returns no rows and the page does not say "該当する空き施設が見つかりませんでした", the run fails instead of reporting no slots.

### Periodic local scan (Toshima + Minato)

Toshima blocks GitHub Actions IPs and Minato needs a manual login, so both run on your own machine, every 30 minutes (at `:00` and `:30`):

```bash
pnpm local:scan
```

- Toshima needs no login. Each round it opens a new tab in the same Chrome and closes it afterwards. If it still cannot connect (`ERR_CONNECTION_TIMED_OUT`), your current network is probably blocked too, e.g. a non-Japan IP or a VPN; the round is skipped and no notification is sent.
- Minato runs in your own Google Chrome, which `pnpm local:scan` starts with a debug port and a separate profile (`~/.dada-sasa-chrome`; Chrome refuses a debug port on the default profile). A normal Chrome gets far fewer reCAPTCHA image challenges than an automated Chromium. Log in yourself in that Chrome; the program only takes over afterwards. The login lives in that profile, so restarting `pnpm local:scan` does not log you out as long as the Chrome stays open. Set `MINATO_BROWSER=playwright` to use the built-in Chromium instead. Every round after login reuses the same tab, so do not close it. If the login expires, a macOS notification asks you to log in again in that window (up to 15 minutes), then it re-scans right away.
- The Minato login expires after roughly 5-18 idle minutes (measured 2026-12-18). Between rounds the loop clicks the in-site "ホーム" link every 5 minutes (`MINATO_KEEPALIVE_MINUTES`, 0 = off) and logs whether the login is still valid, so the log shows how long it really lasts. If it finds the login gone, it goes straight to the re-login prompt.
- Rounds inside JST 01:00-05:59 are skipped. Failures only produce a local notification, never a LINE message.
- `caffeinate -i` keeps the Mac from idle sleep; closing the lid or a full sleep still stops it. Stop with Ctrl+C.
- LINE tokens come from `.env`, the same as CI. The login lifetime past 5 idle minutes has not been measured, so expect to log in again now and then.

## System Requirements

- Node.js 20+
- pnpm 8+

## Development Notes

### About Sumida City Gymnasium Website

Website structure analysis:

- Available slots are indicated by "△" (partially available) and "○" (fully available)
- The website updates monthly, and you need to adjust the URL parameters to view different months

### Customizing Check Logic

To modify the checking logic, edit the `src/check.sumida.spec.ts` file.

## License

MIT
