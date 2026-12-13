# Local agent

The agent is an outbound-only worker. It pairs with the Cloudflare control
plane, polls for commands, runs the existing scraper/Playwright code, streams
logs, and reports results. It never opens a port or needs a tunnel.

## Fresh PC (one click, Windows)

1. Open the dashboard **Devices** page on the new PC.
2. Click **Download start-agent.cmd** (or open `/downloads/start-agent.cmd`).
3. Double-click it and paste the 6-digit pairing code.

The launcher finds or clones the project, installs Node.js (portable, no admin),
npm dependencies, and Chromium, pairs the PC, installs login auto-start, and
starts the agent. Logs: `%APPDATA%\job-agent\agent.log`.

If Windows shows a SmartScreen prompt, choose **More info** then **Run anyway**.
The file contains no secrets; pairing uses the one-time code.

It is safe to run again: it reuses the existing project and will not start a
second agent. Check it any time with `npm run agent:status`.

The dashboard also serves `start-agent.ps1` (the same setup for PowerShell
users), plus `run-agent.ps1` and `install-agent-autostart.ps1` under
`/downloads/`. `npm run sync:downloads` refreshes those copies after editing
the scripts.

It also serves `job-automation-source.zip` - the current agent source, with no
profile, local data, or secrets. The launcher downloads that bundle first, so a
fresh PC gets the same code even if the public GitHub repo is behind. After
changing the agent, run:

```powershell
npm run bundle:agent   # rebuild public/downloads/job-automation-source.zip
npm run deploy         # sync launchers + rebuild bundle + wrangler deploy
```

## 1. Install dependencies

From the repo root:

```bash
npm install
npx playwright install chromium
```

## 2. Pair this computer

Open the dashboard → **Devices** → **Pair a device** and copy the six-digit
code. Then run:

```bash
npm run agent:pair -- --server https://YOUR-WORKER.workers.dev --code 123456
```

The token is saved to:

- Windows: `%APPDATA%\job-agent\config.json`
- Linux/macOS: `~/.config/job-agent/config.json`

Keep this file private. It is the device credential.

By default the agent registers as:

| Platform | Priority | Capabilities |
| --- | --- | --- |
| Linux | 10 | playwright, headless, bb, teletalk, http |
| Windows/macOS | 20 | playwright, headless, headed, bb, teletalk, http |

Override with `--priority`, `--capabilities`, or `--headed`.

## 3. Test it

```bash
npm run agent -- --once
```

From the dashboard's Devices page, queue a **Ping** command first. It should
come back with the Node version and hostname.

## 4. Keep it running

### Easiest: self-locating launcher (Windows)

`start-agent.cmd` in the repo root finds the project itself, checks that this PC
is paired, and starts the agent in the background. It refuses to start a second
copy, so it is safe to double-click any time.

For a one-time setup that also installs login auto-start, double-click
`setup-agent.cmd` or run `npm run agent:setup`. It installs Node.js,
dependencies, and Chromium if needed, then pairs and starts.

```powershell
# from anywhere
C:\path\to\job-automation\start-agent.cmd

# check the project path, Node/deps/browser, pairing, PID and last log lines
npm run agent:status

# install prerequisites without pairing or starting
C:\path\to\job-automation\start-agent.cmd -SetupOnly
```

To start it automatically at every login (no admin rights needed):

```powershell
npm run agent:autostart
```

This writes a silent entry to the Windows Startup folder and creates a
**Job Radar Agent** desktop shortcut. To turn it off:

```powershell
npm run agent:autostart:remove
```

Logs: `%APPDATA%\job-agent\agent.log`. If the repo folder is moved, run
`npm run agent:autostart` again so the startup entry points at the new path.

### Windows Task Scheduler

Run PowerShell as the same user that will run the browser:

```powershell
cd C:\path\to\job-automation
powershell -ExecutionPolicy Bypass -File agent\install\windows-task.ps1
```

Or manually:

```powershell
schtasks /Create /SC ONLOGON /TN "Job Automation Agent" ^
  /TR "node C:\path\to\job-automation\agent\agent.mjs" /F
```

For headed portal login/autofill, keep the task running in the interactive
user session (at logon, not "run whether user is logged on or not").

### Linux systemd

```bash
sudo bash agent/install/install-systemd.sh /path/to/job-automation
```

The unit is installed as `job-agent.service` and restarted automatically.

## Commands

| Command | What it does |
| --- | --- |
| `health.ping` | Returns hostname, Node version, uptime. |
| `scan.bb` | Runs `scripts/scrape.mjs --bb-only`; uploads fresh BB jobs/notices. |
| `scan.teletalk` | Runs the full scraper; uploads fresh Teletalk jobs. |
| `apply.prepare` | Opens the application form, fills the profile, ticks the declaration, uploads a screenshot, stops before submit. |
| `portal.login` | Opens a headed browser and saves the portal session (`headed` capability required). |
| `apply.manual` | Phone-only; desktop agents do not claim it. |
| `apply.submit` | Disabled. Never auto-submits. |

## Safety

- `apply.prepare` calls the shared autofill pipeline but never calls
  `findAndClickSubmit`.
- `apply.submit` is rejected by the Worker unless `ENABLE_SUBMIT=1`; the agent
  also refuses it.
- Profile data is fetched from the encrypted control-plane copy when available,
  otherwise from `config/profile.json` (gitignored).
- Logs are written to `agent.log` in the agent config directory and rotated at
  5 MB.
