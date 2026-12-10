# Verbo dashboard

A web app for managing a Verbo keyboard: skill keys, connected apps and APIs, the
assistant's API key and model, and which phones are paired.

One Node process, no npm dependencies, data in a single SQLite file. Saved tokens and
API keys are encrypted at rest with `SECRET_KEY`.

## Deploy on an Oracle Cloud server

You need a domain (or subdomain) with an A record pointing at the server's public IP.
The keyboard only talks to the dashboard over HTTPS, and Caddy needs the domain to get
a certificate.

1. **Open ports 80 and 443.** In the Oracle console: your instance → subnet → security
   list → add ingress rules for TCP 80 and 443 from `0.0.0.0/0`. Oracle's images also
   block them on the host:

       # Ubuntu image
       sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
       sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
       sudo netfilter-persistent save

       # Oracle Linux image
       sudo firewall-cmd --permanent --add-service=http --add-service=https
       sudo firewall-cmd --reload

2. **Install Docker** (skip if present): `curl -fsSL https://get.docker.com | sudo sh`

3. **Copy this `dashboard` folder to the server**, then inside it:

       cp .env.example .env
       # edit .env: set DOMAIN, and SECRET_KEY to the output of `openssl rand -hex 32`
       sudo docker compose up -d --build

4. Open `https://your-domain`, create your account, then set `ALLOW_SIGNUP=false` in
   `.env` and run `sudo docker compose up -d` again so nobody else can sign up.

## Pair a keyboard

Dashboard → **Keyboards** → **Pair a keyboard** shows a one-time code. In the Verbo app,
under **Dashboard**, enter the site address and the code. The keyboard then pulls its
settings from the dashboard (on pairing, on **Sync now**, and every 10 minutes while in use).

## Continue with Google (sign-in for the web and the app)

The same Google client (set up below) also turns on **Continue with Google** on the sign-in page and in the
phone app. It asks only for name and email (`openid email profile`), so it works even before the Meet,
Calendar and Gmail scopes are approved. Steps 3 and 4 below are all it needs; the redirect URI is the same.

- On the web, the first Google sign-in creates the account. If a password account already has that email,
  it is linked to Google and its password stops working (sign-up never checked email ownership, so this
  stops anyone who registered someone else's address first).
- In the app, **Continue with Google** opens the browser at `/api/auth/google?app=1`. Afterwards the server
  sends the browser back to `verbo://auth` with a one-time pairing code, which only the phone that started
  the sign-in can use (it keeps a secret verifier and sent only its SHA-256). The app pairs itself and syncs.
  The app uses the hosted dashboard address by default; pairing with a code still works for any server.

## Agents, keys and trying skills

- **Agents** are built on a canvas: a trigger, then skills, ready-made acts, tools and actions linked in
  order. Saving stores the layout in `config.agents` and also writes a chain skill (`Chain: a | b | c`) and,
  for copied-text triggers, an auto action. Phones already run those, so older app versions get agents too.
- **Keys** (`config.keymap`) hold a letter to run a skill, an act, a wheel tool or a saved text, in every app
  or in one app (by package name). `keyboard.keysOn` pauses them all.
- **Run** on a skill card and **Test** in the agent editor call `POST /api/run`, which runs each step on the
  user's own AI key. There are no tools on the web, so the reply notes what the phone would do instead.

## Google: Meet, Calendar and Gmail (optional)

With a Google account connected, the keyboard works in it by itself: the **Meeting link** shortcut drops a
real Google Meet link into the message, and skills can save Calendar events (with invites and a Meet link)
and search, read, draft and send Gmail. Users only press **Connect Google** once. Google requires each
server to bring its own client, so whoever runs the server does this one-time setup:

1. In [Google Cloud Console](https://console.cloud.google.com) create a project and enable the
   **Google Meet REST API**, **Google Calendar API** and **Gmail API**.
2. **OAuth consent screen**: External, add your own Google account as a test user, and add the scopes
   `https://www.googleapis.com/auth/meetings.space.created`, `https://www.googleapis.com/auth/calendar.events`,
   `https://www.googleapis.com/auth/gmail.compose` and `https://www.googleapis.com/auth/gmail.readonly`.
3. **Credentials → Create credentials → OAuth client ID → Web application**, with the redirect URI
   `https://your-domain/api/google/callback`.
4. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `PUBLIC_URL` (`https://your-domain`) on the server
   (in `.env` with Docker), then restart it.
5. In the dashboard open **Connections → Google → Connect Google**, sign in and tick every box. On the phone,
   tap **Sync now** under Web dashboard.

The Google sign-in is stored encrypted on the server and never sent to the phone; the phone asks the server
to do each action. If someone unticks Gmail or Calendar on Google's page, only what they allowed is turned on
and the card offers **Reconnect**. While the consent screen is in "Testing", Google expires the sign-in after
seven days and allows up to 100 test users; publishing an app that uses the Gmail scopes needs Google's
verification. Without this setup the Meeting link shortcut still offers an instant no-account (Jitsi) link.

## Verbo Pro

The app's free plan has the keyboard, the wheel, translation, skills and acts. **Pro** adds the assistant chat,
one-tap app shortcuts (Slack, Notion, Todoist, Linear, GitHub, Discord, Calendly), auto actions that run by
themselves, acting on incoming messages, and Google Meet / Calendar / Gmail. The plan is kept on this server with
the account, so a copied APK unlocks nothing; an account can have at most `DEVICE_LIMIT` phones paired (signing in
again on the same phone replaces its old entry, and phones can be removed under Settings → Phones).

Payments go through [Razorpay](https://razorpay.com) payment links (UPI, cards, netbanking):

1. Create a Razorpay account and, in **Test mode** first, make API keys. Put them in `.env` as
   `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`, with `PUBLIC_URL` set.
2. **Webhooks → Add new webhook**: URL `https://your-domain/api/billing/webhook`, event `payment_link.paid`,
   and a secret you also put in `.env` as `RAZORPAY_WEBHOOK_SECRET`. (The return page grants Pro too; the
   webhook makes sure a payment counts even if the buyer closes the browser.)
3. Set the prices (`PRO_LIFETIME_PAISE`, `PRO_MONTH_PAISE`, in paise) and restart.
4. The dashboard's **Pro** page shows the plan and the buy buttons. Test a payment with Razorpay's test UPI or
   card, then switch to Live keys.

To give Pro by hand (testers, a payment taken another way): `docker compose exec dashboard node grant.js EMAIL lifetime`
(or `month`, `days 90`, `free`). Emails in `ADMIN_EMAILS` always have Pro.
Those accounts also get the **Admin** page: every account with its plan, revenue from Razorpay,
signups, plans ending this week, a Change plan button that does what `grant.js` does, and **Give Pro**:
enter any email to give free Pro (lifetime, a month or N days). An existing account gets it at once; an email
without an account gets it when it signs up (password or Google), and may sign up even with `ALLOW_SIGNUP=false`.
Pro given this way counts as "Gift (free Pro)", not as paid.

### Admin page on its own address

Set `ADMIN_DOMAIN=admin.your-domain.com` in `.env` and point that name's DNS at the server, then
`docker compose up -d`. Caddy gets its certificate, and:

- the Admin page is only on `https://admin.your-domain.com`; the main dashboard has no Admin tab for anyone,
  and its `/api/admin/*` answers "Not found";
- the admin address serves only the Admin page and sign-in. Only `ADMIN_EMAILS` accounts can sign in there,
  and there is no sign-up;
- it has its own sign-in (cookies are per address). For Continue with Google there, add
  `https://admin.your-domain.com/api/google/callback` to the OAuth client's redirect URIs in Google Cloud.

Without `ADMIN_DOMAIN`, the Admin tab shows on the main dashboard, only for `ADMIN_EMAILS` accounts.

## Auto-deploy

The server can follow `main` by itself: every 2 minutes it checks GitHub, and when `main` has a new commit
whose dashboard tests passed in GitHub Actions (the `server` check), it pulls it and rebuilds the dashboard.
If the dashboard doesn't answer within a minute, it goes back to the previous commit. GitHub never needs
a key to the server: the server pulls, so nothing secret is stored on GitHub.

Install once, on the server, from the verbo checkout:

    sudo bash dashboard/deploy/install.sh

Then check `/etc/verbo-auto-deploy.env`: `DEPLOY_CMD` (default `docker compose up -d --build`, run in
`dashboard/`) and `HEALTH_URL`. Watch it with `tail -f /var/log/verbo-auto-deploy.log` and
`systemctl list-timers verbo-auto-deploy.timer`. Pause it with `sudo systemctl stop verbo-auto-deploy.timer`.

Notes: commits that only change `app/` are pulled without a restart. A commit whose tests failed is skipped
until `main` moves on. The checkout must have no local commits or edits (`.env` and `data/` are ignored by git).

## Run without Docker

Needs Node 22.13 or newer.

    SECRET_KEY=$(openssl rand -hex 32) PORT=8080 node server.js

Put it behind a reverse proxy that terminates HTTPS and set `TRUST_PROXY=1`. For local
testing over plain http, add `INSECURE_COOKIES=1`. For Google Meet also set `PUBLIC_URL` to the
site's public address, plus the two `GOOGLE_` variables.

## Back up

Everything is in the `verbo-data` volume (`/data/verbo.db`). Back up that file together
with your `SECRET_KEY`.
