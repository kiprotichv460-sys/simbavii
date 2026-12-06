# Digits Trading App

A self-hosted digit trading app built on the Deriv WebSocket API. Supports Matches/Differs, Over/Under, and Even/Odd contract types with real-time tick streaming and digit frequency statistics.

The M5FIRE tab provides read-only candlestick analysis for available Forex pairs, Gold, and Volatility indices on 5-minute, 15-minute, and 1-hour charts. It does not place trades.

The `kingsbviii` terminal scans supported Volatility, 1-second Volatility, and Jump indices using digit-hit and confirmation sequences. OVER 2 requires two hits on digits 0–2 followed by two confirmations from digits 3–6; OVER 1 requires one hit on digits 0–1 followed by two confirmations from digits 4–7. UNDER 7 requires two hits on digits 7–9 followed by two confirmations from digits 3–6; UNDER 8 requires one hit on digits 8–9 followed by two confirmations from digits 2–5. The rolling 1,000-tick percentages are display-only. If OVER 2 loses, the next trade immediately enters UNDER 6 using the losing digit as the entry digit; if UNDER 7 loses, the next trade immediately enters OVER 3 using the losing digit. Recovery trades use a 3-tick duration. Take Profit and Stop Loss lock trading until manually restarted.

## Prerequisites

- Node.js 18.18 or later

## Step 1: Register Your App ID

1. Log in to your Deriv account and go to the [API Token page](https://app.deriv.com/account/api-token) to create a token with the required scopes.
2. Navigate to [App Registration](https://developers.deriv.com/dashboard/) and register a new application.
3. Set the **Redirect URI** to the URL where you will host this app (e.g. `http://localhost:3000` for local development).
4. Copy the **App ID** shown after registration — you will need it in the next step.

## Step 2: Configure `.env.production`

Copy `.env.example` to `.env.production` and fill in your values:

```bash
cp .env.example .env.production
```

Edit `.env.production`:

```env
NEXT_PUBLIC_DERIV_APP_ID=your_app_id_here
# NEXT_PUBLIC_DERIV_REDIRECT_URI=https://your-app.example.com/path/  # optional
NEXT_PUBLIC_DERIV_APP_NAME=your_app_name_here
NEXT_PUBLIC_DERIV_SHOW_APP_NAME=true
NEXT_PUBLIC_DERIV_REFERRAL_LINK=your_referral_link_here
NEXT_PUBLIC_DERIV_OAUTH_SCOPES=trade,account_manage
NEXT_PUBLIC_DERIV_ENV=production
```

| Variable | Description |
|---|---|
| `NEXT_PUBLIC_DERIV_APP_ID` | Your Deriv app ID from the App Registration dashboard |
| `NEXT_PUBLIC_DERIV_REDIRECT_URI` | **Optional.** OAuth redirect URI. When unset, login returns to the URL the app is opened on, so that URL must be registered as a redirect URI in your Deriv app. Set it only to pin a fixed redirect (for example, a URL with a path); it must then exactly match a registered URI. |
| `NEXT_PUBLIC_DERIV_APP_NAME` | In-app display name (header, tab title, favicon). Set in App Builder Customise. OAuth/consent registration name is configured separately and is not this env var. |
| `NEXT_PUBLIC_DERIV_SHOW_APP_NAME` | `true` (default) shows the name next to the logo on desktop; `false` hides it (logo only). Tab title / favicon still use `NEXT_PUBLIC_DERIV_APP_NAME`. |
| `NEXT_PUBLIC_DERIV_REFERRAL_LINK` | Affiliate referral link shown to unauthenticated users (optional) |
| `NEXT_PUBLIC_DERIV_OAUTH_SCOPES` | Comma-separated OAuth scopes (e.g. `trade,account_manage`) |
| `NEXT_PUBLIC_DERIV_ENV` | `production` to connect to the live Deriv endpoint; `preview` for staging |

For local development, copy `.env.production` to `.env.local` — Next.js will load `.env.local` automatically and it takes precedence over `.env.production`.

## Step 3: Local Development

```bash
npm install
npm run dev
```

The app is available at `http://localhost:3000`.

## Step 4: Deploy to Vercel or Build for Production

```bash
npm run build
```

This builds the Next.js app. To deploy on Vercel, import this repository and use the **Next.js** framework preset (Vercel detects it automatically). Keep the project root at the repository root and leave the build and output directory settings at their defaults; this project does not generate an `/out` directory. Add the required `NEXT_PUBLIC_*` environment variables in the Vercel project settings before deploying, then redeploy after changing them.
