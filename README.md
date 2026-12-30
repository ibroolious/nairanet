# NairaNet — live backend (Monnify + VTpass)

Zero-dependency Node 18+ server. It serves the NairaNet app (`../index.html`) and adds real-money endpoints:

- **Monnify** — virtual account per user (the "funding account number"), inflow webhook, and bank withdrawals
- **VTpass** — airtime, data, cable TV, electricity purchases

Secret keys stay in `.env` on this server and never go to the browser.

## 1. Get your accounts and keys

**Monnify** (sandbox first is free)
1. Sign up at monnify.com, open the Developers section of the dashboard.
2. Copy **API Key**, **Secret Key** and **Contract Code** into `.env`.
3. Set the webhook URL in the dashboard to `https://YOUR-DOMAIN/api/webhooks/monnify`.
4. `MONNIFY_SOURCE_ACCOUNT` is your Monnify wallet account number (needed for withdrawals).
5. Note: creating a reserved account requires the customer's **BVN or NIN** per Monnify's current rules.

**VTpass**
1. Register at sandbox.vtpass.com for tests (or vtpass.com for live), then Profile → API Keys.
2. Set API AUTHENTICATION TYPE to "API keys" (or "all"), generate **api key**, **secret key** and **public key**, put them in `.env`.
3. Sandbox wallets have test balance; live accounts need funding and API provisioning by VTpass support.

## 2. Run it

```bash
cd nairanet/live
cp .env.example .env      # then fill in your keys
node server.js            # needs Node 18+ (built-in fetch)
# open http://localhost:8080  -> the app is served
# check http://localhost:8080/api/health -> shows which keys it sees
```

State is stored in `data.json` next to `server.js` (balances, transactions, account refs). Back that up; replace it with a real database before real traffic.

## 3. API (the app calls these; you can also curl them)

Accounts: `POST /api/auth/signup {name,email,password}` and `POST /api/auth/login {email,password}` return a token; send it as `Authorization: Bearer <token>` on every other call. Passwords are salted and hashed (scrypt). The app's live mode shows sign-in and sign-up screens.

- `POST /api/auth/signup`, `POST /api/auth/login` — create an account / sign in, returns a token
- `GET /api/wallet` — balance, virtual accounts, transactions
- `POST /api/virtual-account` `{ "name": "...", "bvn": "..." }` — creates the user's reserved account (funding account number)
- `GET /api/banks` — bank list from Monnify (for withdrawal form)
- `GET /api/variations?serviceID=mtn-data` — VTpass plan list (data bundles, cable bouquets)
- `POST /api/pay` `{ "kind": "airtime", "network": "MTN", "phone": "0803...", "amount": 500 }`
  kinds: `airtime`, `data` (add `variationCode`), `cable` (`provider`, `smartcard`, `variationCode`), `electricity` (`disco`, `meter`, `amount`)
- `POST /api/withdraw` `{ "bankCode": "058", "accountNumber": "0123456789", "accountName": "...", "amount": 5000 }`
- `POST /api/webhooks/monnify` — Monnify notifies a bank transfer landed; signature is checked (`monnify-signature`, HMAC-SHA512 with your secret) and the user's balance is credited once.

Curl example:

```bash
curl -X POST http://localhost:8080/api/auth/signup \
  -H "Content-Type: application/json" \
  -d '{"name":"Your Name","email":"you@example.com","password":"secret123"}'
# returns {"token":"..."} — use it as:  -H "Authorization: Bearer <token>"
```

## 3b. Admin panel

Set `ADMIN_PASSWORD` in `.env`, then open `http://localhost:8080/admin`.
- Summary: users, total wallet balances, transactions, sandbox/live mode
- User list with search, click a user for details and transactions
- Adjust a wallet (positive credits, negative debits) with a note recorded in their history
The admin password is sent as a header over the connection — use HTTPS in production.

## 4. Before real money

- Sessions are stored in data.json; move to a real database and add rate limiting/email verification for production.
- Put the server behind HTTPS (Caddy/nginx/Render/Railway).
- Whitelist Monnify's webhook IP `35.242.133.146` on your server; keep signature checks on.
- Monnify live requires business KYC (CAC/registration documents).
- VTpass live requires sandbox testing first, then provisioning by their support.
- Never put keys in `index.html`. Keep `.env` out of git.
- Test everything in sandbox mode (`MONNIFY_ENV=sandbox`, `VTPASS_ENV=sandbox`) before flipping to `live`.

## 5. index.html and the server

`index.html` now detects this server on load (`GET /api/health`). Opened through `node server.js` it runs in live mode: email sign-in placeholder, real wallet balance, funding account, airtime, data, electricity, cable TV, withdrawals and transaction history all talk to this server. Opened as a plain file (no server around) it stays in demo mode as before.
