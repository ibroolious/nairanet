#!/usr/bin/env node
"use strict";
/*
 * NairaNet live backend — zero dependencies (Node 18+; uses built-in fetch).
 * Funding accounts + payouts: Paystack (dedicated virtual accounts, transfers, webhook)
 *   or Monnify (reserved accounts, disbursements, webhook) — whichever keys are set;
 *   Paystack wins when PAYSTACK_SECRET_KEY is present.
 * Store: Upstash Redis REST when UPSTASH_REDIS_REST_URL/TOKEN are set, else data.json.
 * Referral: invite link per user; first deposit of ₦1,000+ pays ₦1,000 to both sides.
 * Accounts: email + password, username, 4-digit transaction PIN (needed to pay or withdraw).
 * Email: Brevo sends a 6-digit sign-up code; unverified accounts cannot sign in.
 * Admin: /admin panel (summary, users, adjust, delete-user wipe, reset password/PIN, verify email, ban, edit, transactions, CSV export, maintenance mode).
 * VTpass: airtime, data, cable TV, electricity.
 *
 * Run: node server.js   (put your keys in .env next to this file)
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/* ---------- .env loader (no dependency) ---------- */
(function loadEnv() {
  const f = path.join(__dirname, ".env");
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
})();

const PORT = Number(process.env.PORT || 8080);
const DB_FILE = path.join(__dirname, "data.json");
const MONNIFY_BASE = process.env.MONNIFY_ENV === "live" ? "https://api.monnify.com" : "https://sandbox.monnify.com";
const VTPASS_BASE = process.env.VTPASS_ENV === "live" ? "https://vtpass.com/api" : "https://sandbox.vtpass.com/api";
const PAYSTACK_BASE = "https://api.paystack.co";

/* ---------- wallet store: Upstash Redis REST when configured, else a local JSON file ---------- */
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, "");
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const DB_KEY = "nairanet:db";
function redisOn() { return !!(UPSTASH_URL && UPSTASH_TOKEN); }
let dbCache = null;

async function loadDB() {
  if (!redisOn()) {
    try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
    catch { return { users: {}, seenRefs: [] }; }
  }
  if (dbCache) return dbCache;
  const r = await fetch(UPSTASH_URL + "/get/" + encodeURIComponent(DB_KEY), {
    headers: { Authorization: "Bearer " + UPSTASH_TOKEN }
  });
  const j = await r.json().catch(() => ({}));
  try { dbCache = j && j.result ? JSON.parse(j.result) : null; } catch (e) { dbCache = null; }
  if (!dbCache) dbCache = { users: {}, seenRefs: [] };
  return dbCache;
}
async function saveDB(db) {
  if (!redisOn()) {
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
    return;
  }
  dbCache = db;
  await fetch(UPSTASH_URL + "/set/" + encodeURIComponent(DB_KEY), {
    method: "POST",
    headers: { Authorization: "Bearer " + UPSTASH_TOKEN, "Content-Type": "text/plain" },
    body: JSON.stringify(db)
  });
}
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString("hex");
}
function genRefCode(db) {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let tries = 0; tries < 50; tries++) {
    let c = "";
    for (const b of crypto.randomBytes(6)) c += abc[b % abc.length];
    if (!Object.values(db.users).some(u => u.code === c)) return c;
  }
  return "NN" + Date.now().toString(36).toUpperCase();
}
function createUser(db, email, name, password, refCode, username, pin) {
  email = String(email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("valid email required");
  if (String(password || "").length < 6) throw new Error("password must be at least 6 characters");
  if (db.users[email]) throw new Error("an account with this email already exists");
  username = String(username || "").trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new Error("username must be 3-20 letters, numbers or _");
  if (Object.values(db.users).some(u => (u.username || "") === username)) throw new Error("that username is taken");
  if (!/^\d{4}$/.test(String(pin || ""))) throw new Error("transaction PIN must be 4 digits");
  const salt = crypto.randomBytes(16).toString("hex");
  db.users[email] = {
    email,
    name: name || email.split("@")[0],
    username,
    ref: "nn_" + crypto.randomBytes(6).toString("hex"),
    code: genRefCode(db),
    balance: 0,
    accounts: [],
    transactions: [],
    salt,
    passwordHash: hashPassword(password, salt),
    pinHash: hashPassword(String(pin), "pin:" + username),
    createdAt: new Date().toISOString()
  };
  if (refCode) {
    const rc = String(refCode).trim().toUpperCase();
    const referrer = Object.values(db.users).find(u => u.code === rc && u.email !== email);
    if (referrer) db.users[email].referredBy = referrer.email;
  }
  return db.users[email];
}
/* Referral: when an invited user makes a first deposit of at least ₦1,000, both they and the inviter get ₦1,000. */
function maybeReferralBonus(db, user, amount) {
  if (!user || !user.referredBy || user.referralDone) return;
  if (Number(amount) < 1000) return;
  const referrer = db.users[user.referredBy];
  if (!referrer) return;
  credit(user, 1000, "Referral bonus — welcome", "refbonus");
  credit(referrer, 1000, "Referral bonus — " + user.email + " deposited ₦1,000", "refbonus");
  user.referralDone = true;
  referrer.referralEarned = (Number(referrer.referralEarned) || 0) + 1000;
  if (!Array.isArray(referrer.referrals)) referrer.referrals = [];
  referrer.referrals.push(user.email);
}
function checkPassword(user, password) {
  if (!user || !user.salt || !user.passwordHash) return false;
  const expected = Buffer.from(user.passwordHash, "hex");
  const given = Buffer.from(hashPassword(password, user.salt), "hex");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
function checkPin(user, pin) {
  if (!user || !user.pinHash) return true; // older accounts without a PIN
  const given = Buffer.from(hashPassword(String(pin || ""), "pin:" + (user.username || "")), "hex");
  const expected = Buffer.from(user.pinHash, "hex");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
function issueToken(db, user) {
  if (!db.sessions) db.sessions = {};
  const token = crypto.randomBytes(24).toString("hex");
  db.sessions[token] = user.email;
  return token;
}
function authUser(db, req) {
  const h = String(req.headers["authorization"] || "");
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const email = token && db.sessions && db.sessions[token];
  const u = email && db.users[email];
  if (!u) throw new Error("not signed in");
  return u;
}
function getUser(db, email, name) {
  email = String(email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) throw new Error("valid email required");
  if (!db.users[email]) {
    db.users[email] = {
      email,
      name: name || email.split("@")[0],
      ref: "nn_" + crypto.randomBytes(6).toString("hex"),
      balance: 0,
      accounts: [],
      transactions: []
    };
  }
  if (name) db.users[email].name = name;
  return db.users[email];
}

/* ---------- Monnify ---------- */
let tokenCache = { token: null, exp: 0 };

async function monnifyToken(force) {
  if (!force && tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;
  const key = process.env.MONNIFY_API_KEY, sec = process.env.MONNIFY_SECRET_KEY;
  if (!key || !sec) throw new Error("MONNIFY_API_KEY / MONNIFY_SECRET_KEY missing in .env");
  const basic = Buffer.from(key + ":" + sec).toString("base64");
  const r = await fetch(MONNIFY_BASE + "/api/v1/auth/login", {
    method: "POST",
    headers: { Authorization: "Basic " + basic }
  });
  const j = await r.json().catch(() => ({}));
  if (!j.requestSuccessful || !j.responseBody) {
    throw new Error("Monnify auth failed: " + (j.responseMessage || r.status));
  }
  tokenCache = { token: j.responseBody.accessToken, exp: Date.now() + 50 * 60 * 1000 };
  return tokenCache.token;
}

async function monnify(method, pathname, body) {
  let token = await monnifyToken();
  const call = (t) => fetch(MONNIFY_BASE + pathname, {
    method,
    headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  }).then(r => r.json());
  let j = await call(token);
  if (j && j.responseCode === "99") { // token expired
    token = await monnifyToken(true);
    j = await call(token);
  }
  return j;
}

async function createReservedAccount(user, extra) {
  const body = {
    accountReference: user.ref,
    accountName: "NairaNet - " + user.name,
    currencyCode: "NGN",
    contractCode: process.env.MONNIFY_CONTRACT_CODE,
    customerEmail: user.email,
    customerName: user.name,
    getAllAvailableBanks: true
  };
  if (extra && extra.bvn) body.bvn = extra.bvn;
  if (extra && extra.nin) body.nin = extra.nin;
  const j = await monnify("POST", "/api/v2/bank-transfer/reserved-accounts", body);
  if (!j.requestSuccessful) throw new Error("Monnify reserved account: " + (j.responseMessage || JSON.stringify(j)));
  // j.responseBody.accounts = [{ bankName, bankCode, accountNumber }]
  return j.responseBody;
}

async function withdraw(user, { bankCode, accountNumber, accountName, amount }) {
  const reference = "nn_wd_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
  const body = {
    amount: Number(amount),
    reference,
    narration: "NairaNet withdrawal",
    destinationBankCode: String(bankCode),
    destinationAccountNumber: String(accountNumber),
    destinationAccountName: String(accountName || "NairaNet user"),
    currency: "NGN",
    sourceAccountNumber: process.env.MONNIFY_SOURCE_ACCOUNT,
    async: true
  };
  return monnify("POST", "/api/v2/disbursements/single", body);
}

/* ---------- Paystack (funding accounts + payouts) ---------- */
function paystackOn() {
  return !!(process.env.PAYSTACK_SECRET_KEY || "").trim();
}
function paystackLive() {
  return (process.env.PAYSTACK_ENV || "").toLowerCase() === "live" || /^sk_live_/.test(process.env.PAYSTACK_SECRET_KEY || "");
}

async function paystack(method, pathname, body) {
  const r = await fetch(PAYSTACK_BASE + pathname, {
    method,
    headers: { Authorization: "Bearer " + (process.env.PAYSTACK_SECRET_KEY || "").trim(), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  return r.json().catch(() => ({ status: false, message: "Paystack HTTP " + r.status }));
}

function splitName(full) {
  const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] || "NairaNet", last: parts.slice(1).join(" ") || "User" };
}

async function paystackCustomer(user) {
  if (user.paystackCustomer) return user.paystackCustomer;
  const n = splitName(user.name);
  const c = await paystack("POST", "/customer", { email: user.email, first_name: n.first, last_name: n.last });
  if (c && c.status && c.data && c.data.customer_code) return c.data.customer_code;
  const f = await paystack("GET", "/customer?email=" + encodeURIComponent(user.email));
  if (f && f.status && f.data && f.data.customer_code) return f.data.customer_code;
  throw new Error("Paystack customer: " + ((c && c.message) || "could not create customer"));
}

async function createPaystackAccount(user) {
  const customer = await paystackCustomer(user);
  user.paystackCustomer = customer;
  const preferred = process.env.PAYSTACK_PREFERRED_BANK || (paystackLive() ? "titan-paystack" : "test-bank");
  const j = await paystack("POST", "/dedicated_account", { customer, preferred_bank: preferred });
  if (!j || !j.status || !j.data || !j.data.account_number) {
    throw new Error("Paystack dedicated account: " + ((j && j.message) || "no account returned"));
  }
  const d = j.data;
  return {
    accounts: [{
      bankName: (d.bank && d.bank.name) || "Paystack",
      bankCode: (d.bank && d.bank.slug) || "",
      accountNumber: d.account_number,
      accountName: d.account_name || ""
    }]
  };
}

async function paystackWithdraw(user, { bankCode, accountNumber, accountName, amount }) {
  const rc = await paystack("POST", "/transferrecipient", {
    type: "nuban",
    name: String(accountName || user.name || "NairaNet user"),
    account_number: String(accountNumber),
    bank_code: String(bankCode),
    currency: "NGN"
  });
  if (!rc || !rc.status || !rc.data || !rc.data.recipient_code) {
    throw new Error("Paystack recipient: " + ((rc && rc.message) || "could not create recipient"));
  }
  const reference = "nn_wd_" + Date.now() + "_" + crypto.randomBytes(4).toString("hex");
  const t = await paystack("POST", "/transfer", {
    source: "balance",
    amount: Math.round(Number(amount) * 100),
    recipient: rc.data.recipient_code,
    reason: "NairaNet withdrawal",
    reference
  });
  if (t && t.status === false && /otp/i.test(String(t.message || ""))) {
    // live transfers sometimes need OTP approval in the dashboard — surface the message to the admin
    return { ok: false, reference, message: String(t.message || "Paystack requested transfer approval") };
  }
  return { ok: !!(t && t.status), reference, message: (t && t.message) || "Paystack declined the transfer" };
}

/* ---------- VTpass ---------- */
const VTPASS_SERVICE = {
  airtime: { MTN: "mtn", Airtel: "airtel", Glo: "glo", "9mobile": "etisalat" },
  data: { MTN: "mtn-data", Airtel: "airtel-data", Glo: "glo-data", "9mobile": "etisalat-data" },
  cable: { DStv: "dstv", GOtv: "gotv", StarTimes: "startimes" },
  electricity: { IKEDC: "ikeja-electric", EKEDC: "eko-electric", AEDC: "abuja-electric", PHED: "portharcourt-electric", KEDCO: "kano-electric" }
};

async function vtpassPay({ serviceID, billersCode, variationCode, amount, phone, subscriptionType }) {
  const body = {
    request_id: "nn_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex"),
    serviceID,
    billersCode,
    variation_code: variationCode || undefined,
    amount,
    phone
  };
  if (subscriptionType) body.subscription_type = subscriptionType;
  const r = await fetch(VTPASS_BASE + "/pay", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": process.env.VTPASS_API_KEY || "",
      "secret-key": process.env.VTPASS_SECRET_KEY || ""
    },
    body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  return j; // j.code === "000" means success on VTpass
}

/* ---------- email (Brevo) ---------- */
async function sendMail(to, subject, html) {
  const key = (process.env.BREVO_API_KEY || "").trim();
  if (!key) return { ok: false, error: "email sender not configured" };
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { name: process.env.BREVO_SENDER_NAME || "NairaNet", email: process.env.BREVO_SENDER_EMAIL || "ibroolious@gmail.com" },
        to: [{ email: to }],
        subject,
        htmlContent: html
      })
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, id: j.messageId || null, error: j.message || null };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}
function makeCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}
function codeMail(code) {
  return "<div style=\"font-family:Arial,sans-serif;font-size:15px;color:#111\"><p>Your NairaNet verification code is:</p>" +
    "<p style=\"font-size:28px;font-weight:700;letter-spacing:6px\">" + code + "</p>" +
    "<p>It expires in 15 minutes. If you did not sign up for NairaNet, ignore this email.</p></div>";
}

/* ---------- helpers ---------- */
function send(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(s);
}
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function userEmail(req) {
  const e = req.headers["x-user-email"];
  if (!e) throw new Error("missing x-user-email header (placeholder auth — replace with real login before going live)");
  return String(e);
}
function naira(n) {
  const v = Math.round(Number(n) * 100) / 100;
  if (!isFinite(v) || v <= 0) throw new Error("invalid amount");
  return v;
}
function credit(user, amount, label, ref) {
  user.balance = Math.round((user.balance + Number(amount)) * 100) / 100;
  user.transactions.unshift({ at: new Date().toISOString(), label, amount: Number(amount), ref });
  if (user.transactions.length > 200) user.transactions.length = 200;
}
function debit(user, amount, label, ref) {
  if (user.balance + 1e-9 < amount) throw new Error("insufficient balance");
  user.balance = Math.round((user.balance - amount) * 100) / 100;
  user.transactions.unshift({ at: new Date().toISOString(), label, amount: -amount, ref });
  if (user.transactions.length > 200) user.transactions.length = 200;
}

/* ---------- index.html serve-time patch: dead-token fix, invite & earn card, username + PIN signup, email verify screen, account menu ---------- */
const IDX_OLD_FETCH = [
  "  function fetchWallet(){",
  "    if (!LIVE.token){ render(); return; }",
  '    api("/api/wallet").then(function(r){',
  "      if (r.ok){ LIVE.wallet = r.data; render(); }",
  '      else { toast(r.data.error || "Could not load wallet"); render(); }',
  '    }).catch(function(){ toast("Server unreachable"); });',
  "  }"
].join("\n");
const IDX_NEW_FETCH = [
  "  function fetchWallet(){",
  "    if (!LIVE.token){ render(); return; }",
  '    LIVE.err = "";',
  '    api("/api/wallet").then(function(r){',
  "      if (r.ok){ LIVE.wallet = r.data; render(); }",
  '      else if (r.status === 401){',
  '        LIVE.token = ""; LIVE.email = ""; LIVE.wallet = null;',
  '        try { localStorage.removeItem("nn-token"); localStorage.removeItem("nn-email"); } catch(e){}',
  '        window._authMode = "in"; render();',
  "      }",
  '      else { LIVE.err = (r.data && r.data.error) || "Could not load wallet"; render(); }',
  '    }).catch(function(){ LIVE.err = "Server unreachable"; render(); });',
  "  }"
].join("\n");
const IDX_LOADING = '<div class="sec-head" style="margin-top:12px"><h2>Loading wallet…</h2></div>';
const IDX_ERR_LOADING = "' + (LIVE.err ? '<div class=\"sec-head\" style=\"margin-top:12px\"><h2>Could not load your wallet</h2></div><div class=\"muted\" style=\"font-size:13px\">' + esc(LIVE.err) + '</div><button class=\"btn btn-primary\" style=\"width:100%;margin-top:12px\" data-a=\"live-retry\">Try again</button>' : '<div class=\"sec-head\" style=\"margin-top:12px\"><h2>Loading wallet…</h2></div>') + '";
function patchIndex(html) {
  if (!html.includes("data-a=\"live-retry\"")) {
    html = html.replace(IDX_OLD_FETCH, IDX_NEW_FETCH);
    html = html.replace(IDX_LOADING, IDX_ERR_LOADING);
    html = html.replace('if (a === "live-refresh"){ fetchWallet(); closeSheet(); return; }',
      'if (a === "live-refresh"){ fetchWallet(); closeSheet(); return; }\n    if (a === "live-retry"){ LIVE.err = ""; render(); fetchWallet(); return; }');
  }
  if (!html.includes("live-copyref")) {
    html = html.replace(
      '      var body = a === "live-signup" ? { name: nm, email: em, password: pwd } : { email: em, password: pwd };',
      '      var rcode = (location.search.match(/[?&]ref=([A-Za-z0-9]+)/) || [])[1] || "";\n      var body = a === "live-signup" ? { name: nm, email: em, password: pwd, ref: rcode } : { email: em, password: pwd };'
    );
    html = html.replace(
      '\'<div style="margin-top:22px"><button class="btn btn-ghost" style="width:100%" data-a="live-signout">Sign out of this wallet</button></div>\' +',
      '\'<div class="sec-head"><h2>Invite &amp; earn</h2></div>\' +\n' +
      '      \'<div class="cal"><div class="muted" style="font-size:12px">Get ₦1,000 when a friend joins with your link and deposits ₦1,000 — they get ₦1,000 too.</div>\' +\n' +
      '        \'<div class="friend" style="margin-top:8px"><span id="refCode">Loading…</span><button class="sm-btn" data-a="live-copyref">Copy link</button></div>\' +\n' +
      '        \'<div class="friend"><span>Friends joined</span><span id="refCount">0</span></div>\' +\n' +
      '        \'<div class="friend"><span>Earned</span><span id="refEarned">₦0</span></div></div>\' +\n' +
      '      \'<div style="margin-top:22px"><button class="btn btn-ghost" style="width:100%" data-a="live-signout">Sign out of this wallet</button></div>\' +'
    );
    html = html.replace(
      '    app.innerHTML = tab === "home" ? liveHomeHtml() : liveMeHtml();',
      '    app.innerHTML = tab === "home" ? liveHomeHtml() : liveMeHtml();\n    if (tab === "me") loadReferral();'
    );
    html = html.replace(
      '  function liveAuthHtml(){',
      '  function loadReferral(){\n' +
      '    api("/api/referral").then(function(r){\n' +
      '      if (!r.ok) return;\n' +
      '      window._refLink = r.data.link;\n' +
      '      var c = document.getElementById("refCode"); if (c) c.textContent = r.data.link;\n' +
      '      var n = document.getElementById("refCount"); if (n) n.textContent = r.data.invited;\n' +
      '      var e = document.getElementById("refEarned"); if (e) e.textContent = "₦" + Number(r.data.earned || 0).toLocaleString();\n' +
      '    }).catch(function(){});\n' +
      '  }\n\n' +
      '  function liveAuthHtml(){'
    );
    html = html.replace(
      'if (a === "live-retry"){ LIVE.err = ""; render(); fetchWallet(); return; }',
      'if (a === "live-retry"){ LIVE.err = ""; render(); fetchWallet(); return; }\n' +
      '    if (a === "live-copyref"){ var rl = window._refLink || ""; try { navigator.clipboard.writeText(rl); toast("Referral link copied"); } catch(e) { toast(rl || "Open Me again"); } return; }'
    );
  }
  if (!html.includes("authUser")) {
    html = html.replace(
      '(up ? \'<div class="field"><label>Full name</label><input id="authName" placeholder="Your name"></div>\' : \'\') +',
      '(up ? \'<div class="field"><label>Full name</label><input id="authName" placeholder="Your name"></div><div class="field"><label>Username</label><input id="authUser" placeholder="e.g. ibroolious"></div><div class="field"><label>Transaction PIN (4 digits)</label><input id="authPin" type="password" inputmode="numeric" maxlength="4" placeholder="4 digits"></div>\' : \'\') +'
    );
    html = html.replace(
      'var body = a === "live-signup" ? { name: nm, email: em, password: pwd, ref: rcode } : { email: em, password: pwd };',
      'var body = a === "live-signup" ? { name: nm, email: em, password: pwd, ref: rcode, username: val("authUser"), pin: val("authPin") } : { email: em, password: pwd };'
    );
    html = html.replace(
      '  function livePay(payload){\n    toast("Processing…");',
      '  function livePay(payload){\n    if (!payload.pin){ var pp = window.prompt("Enter your 4-digit transaction PIN"); if (!pp) return; payload.pin = pp; }\n    toast("Processing…");'
    );
    html = html.replace(
      'api("/api/withdraw", { method:"POST", body:{ bankCode: wb, accountNumber: wac, accountName: wnm, amount: wam } }).then(function(r){',
      'var wpin = window.prompt("Enter your 4-digit transaction PIN"); if (!wpin) return;\n      api("/api/withdraw", { method:"POST", body:{ bankCode: wb, accountNumber: wac, accountName: wnm, amount: wam, pin: wpin } }).then(function(r){'
    );
  }
  if (!html.includes("live-verify-code")) {
    html = html.replace(
      '        if (r.ok){\n          LIVE.token = r.data.token; LIVE.email = r.data.email;',
      '        if (r.ok && r.data.verify){\n          window._authMode = "code";\n          LIVE.email = r.data.email;\n          toast("Enter the code we emailed you");\n          render();\n          return;\n        }\n        if (r.ok){\n          LIVE.token = r.data.token; LIVE.email = r.data.email;'
    );
    html = html.replace(
      '  function liveAuthHtml(){\n    var up = window._authMode === "up";',
      '  function liveAuthHtml(){\n    if (window._authMode === "code"){\n      return \'<div class="sec-head" style="margin-top:12px"><h2>Verify your email</h2></div>\' +\n        \'<div class="muted" style="font-size:13px">We sent a 6-digit code to \' + esc(LIVE.email) + \' — enter it below.</div>\' +\n        \'<div class="field"><label>Code</label><input id="authCode" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 digits"></div>\' +\n        \'<button class="btn btn-primary" style="width:100%;margin-top:12px" data-a="live-verify-code">Verify &amp; continue</button>\' +\n        \'<button class="btn btn-ghost" style="width:100%;margin-top:10px" data-a="live-resend-code">Resend code</button>\' +\n        \'<div class="foot">NairaNet</div>\';\n    }\n    var up = window._authMode === "up";'
    );
    html = html.replace(
      '    if (a === "live-auth-toggle"){',
      '    if (a === "live-verify-code"){\n      var vc = val("authCode");\n      if (!/^\\d{6}$/.test(vc)){ toast("Enter the 6-digit code"); return; }\n      api("/api/auth/verify-email", { method:"POST", body:{ email: LIVE.email, code: vc } }).then(function(r){\n        if (r.ok){ LIVE.token = r.data.token; LIVE.email = r.data.email; localStorage.setItem("nn-token", LIVE.token); localStorage.setItem("nn-email", LIVE.email); window._authMode = "in"; toast("Email verified"); fetchWallet(); }\n        else toast(r.data.error || "Wrong code");\n      }).catch(function(){ toast("Server unreachable"); });\n      return;\n    }\n    if (a === "live-resend-code"){\n      api("/api/auth/resend-code", { method:"POST", body:{ email: LIVE.email } }).then(function(r){\n        toast(r.ok ? "Code sent" : (r.data.error || "Could not resend"));\n      }).catch(function(){ toast("Server unreachable"); });\n      return;\n    }\n    if (a === "live-auth-toggle"){'
    );
  }
  if (!html.includes("live-changepin")) {
    html = html.replace(
      '\'<div class="sec-head"><h2>Invite &amp; earn</h2></div>\' +',
      '\'<div class="sec-head"><h2>Account</h2></div>\' +\n' +
      '      \'<div class="cal">\' +\n' +
      '      \'<div class="friend" data-a="live-tier"><span>Account tier</span><span class="muted">Tier 1 ›</span></div>\' +\n' +
      '      \'<div class="friend" data-a="live-changepin"><span>Change transaction PIN</span><span class="muted">›</span></div>\' +\n' +
      '      \'<div class="friend"><span>Biometric unlock on this device</span><button class="sm-btn" id="bioBtn" data-a="live-biometric">Off</button></div>\' +\n' +
      '      \'<div class="friend" data-a="live-delete"><span style="color:#e5484d">Delete account</span><span class="muted">›</span></div>\' +\n' +
      '      \'</div>\' +\n' +
      '      \'<div class="sec-head"><h2>Invite &amp; earn</h2></div>\' +'
    );
    html = html.replace(
      '    if (a === "live-copyref"){',
      '    if (a === "live-tier"){ toast("Tier 1 — identity verification opens after launch"); return; }\n' +
      '    if (a === "live-changepin"){ var op = window.prompt("Enter your current 4-digit PIN"); if (!op) return; var np = window.prompt("Enter your new 4-digit PIN"); if (!/^\\d{4}$/.test(np || "")){ toast("New PIN must be 4 digits"); return; } api("/api/auth/change-pin", { method:"POST", body:{ pin: op, newPin: np } }).then(function(r){ toast(r.ok ? "Transaction PIN changed" : (r.data.error || "Could not change PIN")); }).catch(function(){ toast("Server unreachable"); }); return; }\n' +
      '    if (a === "live-biometric"){ var on = false; try { on = localStorage.getItem("nn-bio") !== "1"; localStorage.setItem("nn-bio", on ? "1" : "0"); } catch(e){} var bb = document.getElementById("bioBtn"); if (bb) bb.textContent = on ? "On" : "Off"; toast(on ? "Biometric unlock on for this device" : "Biometric unlock off"); return; }\n' +
      '    if (a === "live-delete"){ if (!window.confirm("Delete your NairaNet account? This cannot be undone.")) return; var dp = window.prompt("Enter your 4-digit PIN to confirm"); if (!dp) return; api("/api/auth/delete-account", { method:"POST", body:{ pin: dp } }).then(function(r){ if (r.ok){ LIVE.token = ""; LIVE.email = ""; LIVE.wallet = null; try { localStorage.removeItem("nn-token"); localStorage.removeItem("nn-email"); } catch(e){} window._authMode = "in"; toast("Account deleted"); render(); } else toast(r.data.error || "Could not delete"); }).catch(function(){ toast("Server unreachable"); }); return; }\n' +
      '    if (a === "live-copyref"){'
    );
    html = html.replace(
      '    if (tab === "me") loadReferral();',
      '    if (tab === "me"){ loadReferral(); var bbtn = document.getElementById("bioBtn"); if (bbtn){ try { bbtn.textContent = localStorage.getItem("nn-bio") === "1" ? "On" : "Off"; } catch(e){} } }'
    );
  }
  return html;
}

/* ---------- HTTP server ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;

    /* --- static: serve index.html and files from the app folder --- */
    if (req.method === "GET" && !p.startsWith("/api/")) {
      const appDir = path.join(__dirname, "..");
      const rel = p === "/" ? "/index.html" : p === "/admin" ? "/admin.html" : p;
      let file = path.normalize(path.join(appDir, rel));
      if (!file.startsWith(appDir) || !fs.existsSync(file)) {
        // fall back to files sitting next to server.js (admin.html, or index.html if copied in)
        const local = path.normalize(path.join(__dirname, rel));
        if (local.startsWith(__dirname) && fs.existsSync(local)) file = local;
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end("Not found"); return;
      }
      const ext = path.extname(file);
      const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
      if (path.basename(file) === "index.html") {
        const sdb = await loadDB();
        if (sdb.flags && sdb.flags.maintenance) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>NairaNet</title></head><body style='background:#07120D;color:#F4F1E7;font-family:Arial,sans-serif;display:grid;place-items:center;height:100vh;margin:0;text-align:center'><div><div style='font-size:22px;font-weight:800'>NairaNet is getting an upgrade</div><div style='opacity:.7;margin-top:8px'>We will be back shortly.</div></div></body></html>");
          return;
        }
      }
      if (ext === ".html") {
        let html = fs.readFileSync(file, "utf8");
        if (path.basename(file) === "index.html") html = patchIndex(html);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
      return;
    }

    /* --- health --- */
    if (req.method === "GET" && p === "/api/health") {
      return send(res, 200, {
        ok: true,
        monnify_configured: !!(process.env.MONNIFY_API_KEY && process.env.MONNIFY_SECRET_KEY && process.env.MONNIFY_CONTRACT_CODE),
        monnify_env: process.env.MONNIFY_ENV || "sandbox",
        vtpass_configured: !!(process.env.VTPASS_API_KEY && process.env.VTPASS_SECRET_KEY),
        vtpass_env: process.env.VTPASS_ENV || "sandbox",
        paystack_configured: paystackOn(),
        paystack_env: paystackOn() ? (paystackLive() ? "live" : "test") : null,
        email_configured: !!(process.env.BREVO_API_KEY || "").trim(),
        storage: redisOn() ? "upstash" : "local-file"
      });
    }

    /* --- maintenance mode: everything except health, admin and webhooks answers 503 --- */
    if (!p.startsWith("/api/admin/") && !p.startsWith("/api/webhooks/")) {
      const mdb = await loadDB();
      if (mdb.flags && mdb.flags.maintenance) return send(res, 503, { error: "NairaNet is under maintenance — back soon" });
    }

    /* --- auth: sign up / sign in --- */
    if (req.method === "POST" && p === "/api/auth/signup") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const user = createUser(db, b.email, b.name, b.password, b.ref, b.username, b.pin);
      user.verified = false;
      user.code6 = makeCode();
      user.code6Exp = Date.now() + 15 * 60 * 1000;
      await saveDB(db);
      const mail = await sendMail(user.email, "Your NairaNet verification code", codeMail(user.code6));
      if (!mail.ok) {
        const token = issueToken(db, user);
        user.verified = true; // never lock a user out because the mail sender failed
        await saveDB(db);
        return send(res, 200, { ok: true, verify: false, token, email: user.email, name: user.name, mail_error: mail.error || "email not sent" });
      }
      return send(res, 200, { ok: true, verify: true, email: user.email, name: user.name });
    }
    if (req.method === "POST" && p === "/api/auth/verify-email") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const email = String(b.email || "").trim().toLowerCase();
      const user = db.users[email];
      if (!user) return send(res, 404, { error: "no account with that email" });
      if (user.verified !== false) { const t0 = issueToken(db, user); await saveDB(db); return send(res, 200, { ok: true, token: t0, email: user.email, name: user.name }); }
      if (!user.code6 || String(b.code || "").trim() !== user.code6) return send(res, 400, { error: "wrong code" });
      if (Date.now() > Number(user.code6Exp || 0)) return send(res, 400, { error: "code expired, tap resend" });
      user.verified = true; delete user.code6; delete user.code6Exp;
      const token = issueToken(db, user);
      await saveDB(db);
      return send(res, 200, { ok: true, token, email: user.email, name: user.name });
    }
    if (req.method === "POST" && p === "/api/auth/resend-code") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const email = String(b.email || "").trim().toLowerCase();
      const user = db.users[email];
      if (!user) return send(res, 404, { error: "no account with that email" });
      user.code6 = makeCode(); user.code6Exp = Date.now() + 15 * 60 * 1000;
      await saveDB(db);
      const mail = await sendMail(user.email, "Your NairaNet verification code", codeMail(user.code6));
      return send(res, mail.ok ? 200 : 502, { ok: mail.ok, error: mail.ok ? undefined : (mail.error || "email not sent") });
    }
    if (req.method === "POST" && p === "/api/auth/login") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const email = String(b.email || "").trim().toLowerCase();
      const user = db.users[email];
      if (!checkPassword(user, b.password)) return send(res, 401, { error: "wrong email or password" });
      if (user && user.banned) return send(res, 403, { error: "this account is suspended" });
      if (user && user.verified === false) return send(res, 403, { error: "verify your email first", verify: true, email: user.email });
      const token = issueToken(db, user);
      await saveDB(db);
      return send(res, 200, { ok: true, token, email: user.email, name: user.name });
    }

    /* --- account: change PIN, delete account --- */
    if (req.method === "POST" && p === "/api/auth/change-pin") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const user = authUser(db, req);
      if (user.pinHash && !checkPin(user, b.pin)) return send(res, 403, { error: "current PIN is wrong" });
      if (!/^\d{4}$/.test(String(b.newPin || ""))) return send(res, 400, { error: "new PIN must be 4 digits" });
      user.pinHash = hashPassword(String(b.newPin), "pin:" + (user.username || ""));
      await saveDB(db);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && p === "/api/auth/delete-account") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const user = authUser(db, req);
      if (user.pinHash && !checkPin(user, b.pin)) return send(res, 403, { error: "PIN is wrong" });
      if (Number(user.balance) > 0) return send(res, 400, { error: "withdraw your ₦" + Number(user.balance).toLocaleString() + " balance first" });
      const email = user.email;
      for (const [t, e] of Object.entries(db.sessions || {})) if (e === email) delete db.sessions[t];
      delete db.users[email];
      await saveDB(db);
      return send(res, 200, { ok: true });
    }

    /* --- wallet read --- */
    if (req.method === "GET" && p === "/api/wallet") {
      const db = await loadDB();
      const user = authUser(db, req);
      if (user.banned) return send(res, 403, { error: "this account is suspended" });
      return send(res, 200, { balance: user.balance, accounts: user.accounts, transactions: user.transactions, ref: user.ref });
    }

    /* --- referral: my invite link and stats --- */
    if (req.method === "GET" && p === "/api/referral") {
      const db = await loadDB();
      const user = authUser(db, req);
      if (!user.code) { user.code = genRefCode(db); await saveDB(db); }
      const host = String(req.headers["x-forwarded-host"] || req.headers["host"] || "nairanet.onrender.com").split(",")[0].trim();
      return send(res, 200, {
        code: user.code,
        link: "https://" + host + "/?ref=" + user.code,
        invited: Array.isArray(user.referrals) ? user.referrals.length : 0,
        earned: Number(user.referralEarned) || 0,
        referredBy: user.referredBy || null,
        bonusDone: !!user.referralDone
      });
    }

    /* --- create virtual account (Paystack dedicated account, or Monnify reserved account) --- */
    if (req.method === "POST" && p === "/api/virtual-account") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const user = authUser(db, req);
      if (b.name) user.name = b.name;
      if (!user.accounts.length) {
        const acct = paystackOn()
          ? await createPaystackAccount(user)
          : await createReservedAccount(user, { bvn: b.bvn, nin: b.nin });
        user.accounts = (acct.accounts || []).map(a => ({ bankName: a.bankName, bankCode: a.bankCode, accountNumber: a.accountNumber }));
      }
      await saveDB(db);
      return send(res, 200, { accounts: user.accounts });
    }

    /* --- VTpass plan variations (data, cable) --- */
    if (req.method === "GET" && p === "/api/variations") {
      const serviceID = url.searchParams.get("serviceID") || "";
      const r = await fetch(VTPASS_BASE + "/service-variations?serviceID=" + encodeURIComponent(serviceID), {
        headers: {
          "api-key": process.env.VTPASS_API_KEY || "",
          "public-key": process.env.VTPASS_PUBLIC_KEY || ""
        }
      });
      const j = await r.json().catch(() => ({}));
      return send(res, 200, j);
    }

    /* --- bank list (for withdrawal) --- */
    if (req.method === "GET" && p === "/api/banks") {
      if (paystackOn()) {
        const j = await paystack("GET", "/bank?country=nigeria&currency=NGN&type=nuban");
        const list = (j && j.data) || [];
        return send(res, 200, { responseBody: list.map(b => ({ name: b.name, code: b.code })) });
      }
      const j = await monnify("GET", "/api/v1/banks");
      return send(res, 200, j);
    }

    /* --- pay a bill via VTpass --- */
    if (req.method === "POST" && p === "/api/pay") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const user = authUser(db, req);
      if (user.banned) return send(res, 403, { error: "this account is suspended" });
      const amount = naira(b.amount);

      let serviceID, billersCode, phone, variationCode = b.variationCode, subscriptionType;
      if (b.kind === "airtime") {
        serviceID = VTPASS_SERVICE.airtime[b.network];
        billersCode = phone = b.phone;
      } else if (b.kind === "data") {
        serviceID = VTPASS_SERVICE.data[b.network];
        billersCode = phone = b.phone;
      } else if (b.kind === "cable") {
        serviceID = VTPASS_SERVICE.cable[b.provider];
        billersCode = b.smartcard;
        phone = b.phone || user.phone || "08000000000";
        subscriptionType = "change";
      } else if (b.kind === "electricity") {
        serviceID = VTPASS_SERVICE.electricity[b.disco];
        billersCode = b.meter;
        phone = b.phone || user.phone || "08000000000";
      } else {
        return send(res, 400, { error: "unknown kind" });
      }
      if (!serviceID) return send(res, 400, { error: "unknown provider/network" });
      if (!billersCode) return send(res, 400, { error: "missing number" });
      if (!process.env.VTPASS_API_KEY) return send(res, 400, { error: "VTpass not configured: add VTPASS_API_KEY and VTPASS_SECRET_KEY to .env" });
      if (!checkPin(user, b.pin)) return send(res, 403, { error: "wrong transaction PIN" });

      debit(user, amount, "VTpass " + b.kind + " (" + serviceID + ")", "pending");
      await saveDB(db);

      let j;
      try {
        j = await vtpassPay({ serviceID, billersCode, variationCode, amount, phone, subscriptionType });
      } catch (e) {
        credit(user, amount, "Refund: VTpass request failed", "refund");
        await saveDB(db);
        return send(res, 502, { error: "VTpass request failed", detail: String(e.message || e) });
      }

      if (j && j.code === "000") {
        user.transactions[0].ref = (j.content && j.content.transactions && j.content.transactions.transactionId) || "ok";
        await saveDB(db);
        return send(res, 200, { ok: true, vtpass: j });
      }
      // failed or pending -> refund so the wallet is never wrongly charged
      credit(user, amount, "Refund: VTpass did not complete", "refund");
      await saveDB(db);
      return send(res, 402, { ok: false, error: (j && (j.response_description || j.response_description || "VTpass declined")), code: j && j.code, vtpass: j });
    }

    /* --- withdraw to a Nigerian bank (Paystack transfer, or Monnify disbursement) --- */
    if (req.method === "POST" && p === "/api/withdraw") {
      const raw = await readBody(req);
      const b = JSON.parse(raw.toString() || "{}");
      const db = await loadDB();
      const user = authUser(db, req);
      if (user.banned) return send(res, 403, { error: "this account is suspended" });
      const amount = naira(b.amount);
      if (!/^\d{10}$/.test(String(b.accountNumber || ""))) return send(res, 400, { error: "account number must be 10 digits" });
      if (!b.bankCode) return send(res, 400, { error: "bankCode required" });
      if (amount > user.balance) return send(res, 400, { error: "insufficient balance" });
      if (!checkPin(user, b.pin)) return send(res, 403, { error: "wrong transaction PIN" });

      debit(user, amount, "Withdrawal to " + (b.accountName || b.accountNumber), "pending");
      await saveDB(db);

      let j;
      const ps = paystackOn();
      try {
        j = ps ? await paystackWithdraw(user, b) : await withdraw(user, b);
      } catch (e) {
        credit(user, amount, "Refund: withdrawal request failed", "refund");
        await saveDB(db);
        return send(res, 502, { error: "withdrawal request failed", detail: String(e.message || e) });
      }
      const paid = ps ? !!(j && j.ok) : !!(j && j.requestSuccessful);
      const ref = ps ? (j && j.reference) : (j && j.responseBody && j.responseBody.reference);
      if (paid) {
        user.transactions[0].ref = ref || "pending";
        await saveDB(db);
        return send(res, 200, { ok: true, provider: ps ? "paystack" : "monnify", reference: ref });
      }
      credit(user, amount, "Refund: withdrawal declined", "refund");
      await saveDB(db);
      return send(res, 402, { ok: false, error: (j && (j.message || j.responseMessage)) || "the bank declined the transfer" });
    }

    /* --- Monnify webhook: credit the wallet when a transfer lands --- */
    if (req.method === "POST" && p === "/api/webhooks/monnify") {
      const raw = await readBody(req); // must be raw bytes for signature check
      const sig = req.headers["monnify-signature"];
      const secret = process.env.MONNIFY_SECRET_KEY || "";
      if (sig && secret) {
        const expected = crypto.createHmac("sha512", secret).update(raw).digest();
        const given = Buffer.from(String(sig).trim(), "hex");
        if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
          return send(res, 401, { error: "bad signature" });
        }
      } else if ((process.env.MONNIFY_ENV || "sandbox") === "live") {
        return send(res, 401, { error: "missing signature" });
      }
      const note = JSON.parse(raw.toString() || "{}");
      const d = note.eventData || {};
      const ref = d.transactionReference || d.paymentReference;
      const db = await loadDB();
      if (note.eventType === "SUCCESSFUL_TRANSACTION" && ref && !db.seenRefs.includes(ref)) {
        const user = Object.values(db.users).find(u => u.ref === d.accountReference);
        if (user) {
          const amt = Number(d.amountPaid || d.settlementAmount || 0);
          credit(user, amt, "Wallet funding (bank transfer)", ref);
          maybeReferralBonus(db, user, amt);
          db.seenRefs.push(ref);
          if (db.seenRefs.length > 2000) db.seenRefs.splice(0, db.seenRefs.length - 2000);
          await saveDB(db);
        }
      }
      return send(res, 200, { ok: true });
    }

    /* --- Paystack webhook: credit the wallet when a bank transfer lands in a customer's account --- */
    if (req.method === "POST" && p === "/api/webhooks/paystack") {
      const raw = await readBody(req);
      const secret = (process.env.PAYSTACK_SECRET_KEY || "").trim();
      const sig = String(req.headers["x-paystack-signature"] || "").trim();
      const expected = crypto.createHmac("sha512", secret).update(raw).digest("hex");
      if (!secret || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
        return send(res, 401, { error: "bad signature" });
      }
      const ev = JSON.parse(raw.toString() || "{}");
      const d = ev.data || {};
      if (ev.event === "charge.success" && d.status === "success") {
        const ref = d.reference || (d.id != null ? "ps_" + d.id : "");
        const db = await loadDB();
        if (!db.seenRefs) db.seenRefs = [];
        if (ref && !db.seenRefs.includes(ref)) {
          const acctNo = (d.authorization && d.authorization.receiver_bank_account_number) || "";
          const email = String((d.customer && d.customer.email) || "").toLowerCase();
          const users = Object.values(db.users);
          const user = users.find(u => (u.accounts || []).some(a => String(a.accountNumber) === String(acctNo))) || (email && db.users[email]);
          if (user) {
            const amt = Math.round(Number(d.amount || 0)) / 100;
            credit(user, amt, "Wallet funding (bank transfer)", ref);
            maybeReferralBonus(db, user, amt);
            db.seenRefs.push(ref);
            if (db.seenRefs.length > 2000) db.seenRefs.splice(0, db.seenRefs.length - 2000);
            await saveDB(db);
          }
        }
      }
      return send(res, 200, { ok: true });
    }

    /* --- admin panel --- */
    if (p.startsWith("/api/admin/")) {
      const expected = process.env.ADMIN_PASSWORD || "";
      if (!expected) return send(res, 503, { error: "Set ADMIN_PASSWORD in .env to use the admin panel" });
      if (String(req.headers["x-admin-password"] || "") !== expected) return send(res, 401, { error: "wrong admin password" });

      if (req.method === "POST" && p === "/api/admin/reset-password") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        const u = db.users[String(b.email || "").toLowerCase()];
        if (!u) return send(res, 404, { error: "no such user" });
        const tmp = ("NN" + crypto.randomBytes(3).toString("hex")).toUpperCase() + "!";
        u.salt = crypto.randomBytes(16).toString("hex");
        u.passwordHash = hashPassword(tmp, u.salt);
        for (const [t, e] of Object.entries(db.sessions || {})) if (e === u.email) delete db.sessions[t];
        await saveDB(db);
        return send(res, 200, { ok: true, password: tmp });
      }
      if (req.method === "POST" && p === "/api/admin/reset-pin") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        const u = db.users[String(b.email || "").toLowerCase()];
        if (!u) return send(res, 404, { error: "no such user" });
        const pin = /^\d{4}$/.test(String(b.pin || "")) ? String(b.pin) : String(Math.floor(1000 + Math.random() * 9000));
        u.pinHash = hashPassword(pin, "pin:" + (u.username || ""));
        await saveDB(db);
        return send(res, 200, { ok: true, pin });
      }
      if (req.method === "POST" && p === "/api/admin/verify-email") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        const u = db.users[String(b.email || "").toLowerCase()];
        if (!u) return send(res, 404, { error: "no such user" });
        u.verified = true; delete u.code6; delete u.code6Exp;
        await saveDB(db);
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && p === "/api/admin/ban") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        const u = db.users[String(b.email || "").toLowerCase()];
        if (!u) return send(res, 404, { error: "no such user" });
        u.banned = !!b.banned;
        if (u.banned) for (const [t, e] of Object.entries(db.sessions || {})) if (e === u.email) delete db.sessions[t];
        await saveDB(db);
        return send(res, 200, { ok: true, banned: u.banned });
      }
      if (req.method === "POST" && p === "/api/admin/edit-user") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        const oldEmail = String(b.email || "").toLowerCase();
        const u = db.users[oldEmail];
        if (!u) return send(res, 404, { error: "no such user" });
        if (b.name) u.name = String(b.name).trim();
        if (b.username) u.username = String(b.username).trim().toLowerCase();
        const newEmail = String(b.newEmail || "").trim().toLowerCase();
        if (newEmail && newEmail !== oldEmail) {
          if (db.users[newEmail]) return send(res, 400, { error: "that email is already used" });
          u.email = newEmail; db.users[newEmail] = u; delete db.users[oldEmail];
          for (const [t, e] of Object.entries(db.sessions || {})) if (e === oldEmail) db.sessions[t] = newEmail;
        }
        await saveDB(db);
        return send(res, 200, { ok: true, email: u.email });
      }
      if (req.method === "GET" && p === "/api/admin/transactions") {
        const db = await loadDB();
        const all = [];
        for (const u of Object.values(db.users)) for (const t of (u.transactions || [])) all.push({ email: u.email, at: t.at, label: t.label, amount: t.amount, ref: t.ref });
        all.sort((a, b) => String(b.at).localeCompare(String(a.at)));
        return send(res, 200, { transactions: all.slice(0, 300) });
      }
      if (req.method === "GET" && p === "/api/admin/export") {
        const db = await loadDB();
        const rows = [["email", "name", "username", "balance", "banned", "joined"]];
        for (const u of Object.values(db.users)) rows.push([u.email, u.name || "", u.username || "", String(u.balance || 0), u.banned ? "yes" : "no", u.createdAt || ""]);
        const csv = rows.map(r => r.map(c => '"' + String(c).replace(/"/g, '""') + '"').join(",")).join("\n");
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="nairanet-users.csv"' });
        res.end(csv); return;
      }
      if (req.method === "GET" && p === "/api/admin/flags") {
        const db = await loadDB();
        return send(res, 200, { maintenance: !!(db.flags && db.flags.maintenance) });
      }
      if (req.method === "POST" && p === "/api/admin/flags") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        db.flags = db.flags || {};
        db.flags.maintenance = !!b.maintenance;
        await saveDB(db);
        return send(res, 200, { ok: true, maintenance: db.flags.maintenance });
      }
      if (req.method === "GET" && p === "/api/admin/summary") {
        const db = await loadDB();
        const users = Object.values(db.users);
        return send(res, 200, {
          users: users.length,
          total_balance: users.reduce((s, u) => s + (Number(u.balance) || 0), 0),
          transactions: users.reduce((s, u) => s + (u.transactions ? u.transactions.length : 0), 0),
          monnify_env: process.env.MONNIFY_ENV || "sandbox",
          vtpass_env: process.env.VTPASS_ENV || "sandbox",
          paystack_env: paystackOn() ? (paystackLive() ? "live" : "test") : null
        });
      }
      if (req.method === "GET" && p === "/api/admin/users") {
        const db = await loadDB();
        const users = Object.values(db.users).map(u => ({ email: u.email, name: u.name, balance: u.balance, banned: !!u.banned, verified: u.verified !== false, txn_count: u.transactions ? u.transactions.length : 0 }));
        return send(res, 200, { users: users.sort((a, b) => b.balance - a.balance) });
      }
      if (req.method === "GET" && p === "/api/admin/user") {
        const db = await loadDB();
        const email = String(url.searchParams.get("email") || "").toLowerCase();
        const u = db.users[email];
        if (!u) return send(res, 404, { error: "no such user" });
        return send(res, 200, { user: u });
      }
      if (req.method === "POST" && p === "/api/admin/adjust") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        const email = String(b.email || "").toLowerCase();
        const u = db.users[email];
        if (!u) return send(res, 404, { error: "no such user" });
        const amt = Number(b.amount);
        if (!isFinite(amt) || amt === 0) return send(res, 400, { error: "invalid amount" });
        if (u.balance + amt < 0) return send(res, 400, { error: "would make balance negative" });
        u.balance = Math.round((u.balance + amt) * 100) / 100;
        u.transactions.unshift({ at: new Date().toISOString(), label: "Admin: " + (b.note || "adjustment"), amount: amt, ref: "admin" });
        if (u.transactions.length > 200) u.transactions.length = 200;
        await saveDB(db);
        return send(res, 200, { ok: true, balance: u.balance });
      }
      if (req.method === "POST" && p === "/api/admin/delete-user") {
        const raw = await readBody(req);
        const b = JSON.parse(raw.toString() || "{}");
        const db = await loadDB();
        const email = String(b.email || "").toLowerCase();
        const u = db.users[email];
        if (!u) return send(res, 404, { error: "no such user" });
        if (Number(u.balance) > 0 && !b.force) return send(res, 400, { error: "user still has ₦" + Number(u.balance).toLocaleString() + " — pass force to wipe anyway" });
        for (const [t, e] of Object.entries(db.sessions || {})) if (e === email) delete db.sessions[t];
        delete db.users[email];
        await saveDB(db);
        return send(res, 200, { ok: true });
      }
    }

    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 400, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => {
  console.log("NairaNet live server on http://localhost:" + PORT);
  console.log("Funding provider:", paystackOn() ? ("Paystack " + (paystackLive() ? "live" : "test")) : ("Monnify " + (process.env.MONNIFY_ENV || "sandbox")), "| VTpass env:", process.env.VTPASS_ENV || "sandbox", "| store:", redisOn() ? "upstash" : "local-file", "| email:", (process.env.BREVO_API_KEY || "").trim() ? "brevo" : "off");
});
