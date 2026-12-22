# Deploying to cPanel from GitHub

Every merge into `main` deploys itself:

1. The **Tests** workflow runs on `main`.
2. If it passes, **Deploy to cPanel** (the API: `src` and the package files) uploads the result to the
   server over SSH, installs packages only when the package list changed,
   restarts the app, and checks that `CPANEL_HEALTH_URL` answers.

If any step fails, the live site is left as it was before the failed step.
Nothing happens until the settings below are in place. Until then the workflow is skipped.

What it never touches on the server: `node_modules` (other than installing into
it), `.env`, logs, `tmp`, uploads — anything it isn't deploying.

---

## One-time setup

### 1. The app in cPanel

In **cPanel → Setup Node.js App** the app must already exist (Node.js 20 or 22,
Production mode, startup file `src/server.js`), with its environment variables set
there (MONGO_URI, JWT_SECRET, FRONTEND_URL, TRUST_PROXY=1, …).

At the top of the app's page cPanel shows a command like:

```
source /home/YOURUSER/nodevenv/gems-api/22/bin/activate && cd /home/YOURUSER/gems-api
```

You need two parts of it:
- the **activate path**: `/home/YOURUSER/nodevenv/gems-api/22/bin/activate`
- the **app folder**: `/home/YOURUSER/gems-api`

### 2. An SSH key for GitHub

On your own computer (Terminal on Mac/Linux, PowerShell on Windows):

```
ssh-keygen -t ed25519 -N "" -C github-deploy -f gems-deploy
```

That makes two files: `gems-deploy` (private, goes to GitHub) and
`gems-deploy.pub` (public, goes to cPanel).

In **cPanel → SSH Access → Manage SSH Keys → Import Key**: give it a name,
paste the contents of `gems-deploy.pub` into *Public Key*, Import. Then back
in the list, **Manage → Authorize**.

No *SSH Access* in cPanel? Ask your host to turn on shell (SSH) access.
Your host will also tell you the SSH port. It is often 22, but some hosts use another, e.g. 21098 or 2222.

You can use the same key for both repos.

### 3. The server's fingerprint

So GitHub only ever talks to your real server, on your computer run:

```
ssh-keyscan -p PORT your-server-hostname
```

and keep the lines it prints for the next step.

### 4. Settings in GitHub

In this repo: **Settings → Secrets and variables → Actions**.

**Secrets** tab → *New repository secret*:

| Name | Value |
|---|---|
| `CPANEL_SSH_KEY` | the whole contents of the private file `gems-deploy` |
| `CPANEL_SSH_KNOWN_HOSTS` | the lines from step 3 |

**Variables** tab → *New repository variable*:

| Name | Example | |
|---|---|---|
| `CPANEL_HOST` | `server123.yourhost.com` | the server you log in to |
| `CPANEL_USER` | `gthinkgr` | your cPanel username |
| `CPANEL_SSH_PORT` | `22` | |
| `CPANEL_APP_PATH` | `/home/gthinkgr/gems-api` | the app folder from step 1 |
| `CPANEL_NODE_VENV` | `/home/gthinkgr/nodevenv/gems-api/22/bin/activate` | the activate path from step 1 |
| `CPANEL_HEALTH_URL` | `https://gems-api.gthinkgroup.com/health` | must answer after a deploy |

Then delete `gems-deploy` from your computer, or keep it somewhere safe.

### 5. First deploy

**Actions → Deploy to cPanel → Run workflow** (branch `main`). Watch it run.
Green means it is live.

---

## Day to day

- **To deploy:** merge into `main`. Progress shows under **Actions**.
- **Go back to an earlier version:** in **Actions → Deploy to cPanel**, open
  the run for the version you want, then click **Re-run all jobs**. It deploys that commit again.
- **Deploy by hand:** every run keeps its files for two weeks under the run's
  *Artifacts*. Download them and upload them in File Manager as before.
- **Ask before each deploy:** *Settings → Environments → production → Required reviewers*.
  Each deploy will then wait for a click.

## Not done for you

- Environment variables on the server: set them in cPanel's Setup Node.js App.
- One-off data fixes such as `npm run db:fix-void-reversals`: run them in cPanel's
  Terminal after entering the app's environment (the command from step 1).
- Database backups.

## If a deploy fails

Open the failed run in **Actions**; the red step says why.

- *Permission denied (publickey)*: the key isn't authorised in cPanel (step 2), or `CPANEL_USER` is wrong.
- *Host key verification failed*: `CPANEL_SSH_KNOWN_HOSTS` doesn't match the server (redo step 3).
- *node_modules is managed by cPanel*: set `CPANEL_NODE_VENV` (step 1).
- *did not answer after the deploy*: the app didn't start. Look at its log in cPanel
  (`stderr.log` in the app folder) and fix, then re-run.

The scripts are in `scripts/cpanel/`.
