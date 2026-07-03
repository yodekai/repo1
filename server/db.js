// server/db.js — account + squad store.
// Reads are synchronous from an in-memory model (the game loop never awaits).
// Persistence backend is Postgres when DATABASE_URL is set (Railway/production),
// otherwise a local JSON file (dev). Public function signatures are unchanged.
'use strict';
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── PIN hashing (salted scrypt) ──
function _hashPin(pin, salt) {
  salt = salt || crypto.randomBytes(8).toString('hex');
  const h = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return salt + ':' + h;
}
function _verifyPin(pin, stored) {
  if (!stored || stored.indexOf(':') < 0) return false;
  const salt = stored.split(':')[0];
  return _hashPin(pin, salt) === stored;
}

// ── Backend selection ──
const PG_URL = process.env.DATABASE_URL || '';
const USE_PG = !!PG_URL;

const DATA_DIR = path.join(__dirname, '..', 'data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SQUADS_FILE   = path.join(DATA_DIR, 'squads.json');

// In-memory source of truth for all reads.
let accounts = {};
let squads   = {};

let pool = null;
let ready = false;

// ── JSON fallback helpers (dev) ──
function _loadJson(file, def) {
  try {
    if (!fs.existsSync(file)) return def;
    return JSON.parse(fs.readFileSync(file, 'utf8') || JSON.stringify(def));
  } catch (e) { console.error('db load error', file, e); return def; }
}

// ── init(): hydrate the in-memory model. MUST be awaited before serving. ──
async function init() {
  if (USE_PG) {
    const { Pool } = require('pg');
    const internal = /railway\.internal|localhost|127\.0\.0\.1/.test(PG_URL);
    pool = new Pool({
      connectionString: PG_URL,
      ssl: internal ? false : { rejectUnauthorized: false },
      max: 5,
    });
    await pool.query(`CREATE TABLE IF NOT EXISTS accounts (email TEXT PRIMARY KEY, data JSONB NOT NULL)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS squads   (id    TEXT PRIMARY KEY, data JSONB NOT NULL)`);
    // One-time seed: if the DB is empty but a local JSON file exists, import it.
    const cnt = await pool.query(`SELECT COUNT(*)::int AS n FROM accounts`);
    if (cnt.rows[0].n === 0 && fs.existsSync(ACCOUNTS_FILE)) {
      const legacyA = _loadJson(ACCOUNTS_FILE, {});
      const legacyS = _loadJson(SQUADS_FILE, {});
      for (const [email, data] of Object.entries(legacyA)) accounts[email] = data;
      for (const [id, data] of Object.entries(legacyS)) squads[id] = data;
      _dirtyAll(); await _flush();
      console.log(`[db] seeded Postgres from local JSON (${Object.keys(accounts).length} accounts)`);
    } else {
      const ra = await pool.query(`SELECT email, data FROM accounts`);
      for (const row of ra.rows) accounts[row.email] = row.data;
      const rs = await pool.query(`SELECT id, data FROM squads`);
      for (const row of rs.rows) squads[row.id] = row.data;
    }
    console.log(`[db] Postgres ready — ${Object.keys(accounts).length} accounts, ${Object.keys(squads).length} squads`);
  } else {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    accounts = _loadJson(ACCOUNTS_FILE, {});
    squads   = _loadJson(SQUADS_FILE, {});
    console.log(`[db] JSON store (dev) — ${Object.keys(accounts).length} accounts`);
  }
  ready = true;
}

// ── Dirty tracking + persistence ──
let _dirtyAccts = new Set();
let _squadsDirty = false;        // squads are few — rewrite the whole set on change
function _markAcct(email) { if (email) _dirtyAccts.add(email); }
function _dirtyAll() { for (const e in accounts) _dirtyAccts.add(e); _squadsDirty = true; }

let saveTimer = null;
let _flushing = null;
function _scheduleSave(email) {
  _markAcct(email);
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; _flush().catch(e => console.error('flush err', e)); }, 2000);
}

async function _flush() {
  if (_flushing) { return _flushing.then(() => _flush()); }
  const acctBatch = [..._dirtyAccts]; _dirtyAccts.clear();
  const squadsChanged = _squadsDirty; _squadsDirty = false;
  if (acctBatch.length === 0 && !squadsChanged) return;

  _flushing = (async () => {
    if (USE_PG) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const email of acctBatch) {
          if (!accounts[email]) continue;
          await client.query(
            `INSERT INTO accounts (email, data) VALUES ($1, $2)
             ON CONFLICT (email) DO UPDATE SET data = EXCLUDED.data`,
            [email, accounts[email]]
          );
        }
        if (squadsChanged) {
          await client.query('DELETE FROM squads');
          for (const id in squads) {
            await client.query(`INSERT INTO squads (id, data) VALUES ($1, $2)`, [id, squads[id]]);
          }
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        // re-queue so we retry on the next flush rather than lose the write
        for (const e2 of acctBatch) _dirtyAccts.add(e2);
        if (squadsChanged) _squadsDirty = true;
        throw e;
      } finally { client.release(); }
    } else {
      try { fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts)); } catch(e){ console.error('save accounts', e); }
      try { fs.writeFileSync(SQUADS_FILE, JSON.stringify(squads)); } catch(e){ console.error('save squads', e); }
    }
  })();
  try { await _flushing; } finally { _flushing = null; }
}

// Force an immediate write; awaitable (shutdown handler awaits this).
async function flushNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  _dirtyAll();
  await _flush();
}

function _validEmail(e) {
  return typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length < 100;
}

// ── Accounts ──
function getOrCreateAccount(email, defaults) {
  if (!_validEmail(email)) return null;
  email = email.toLowerCase().trim();
  if (!accounts[email]) {
    accounts[email] = {
      email,
      name: defaults.name || 'Player',
      pinHash: defaults.pinHash || null,
      profile: { gear: defaults.gear || 'none', bio: defaults.bio || '' },
      equipped: { gunSkin: null, head: null, body: null, cloak: null },
      owned: [], coins: 500, wins: 0, losses: 0, pkKills: 0, pkDeaths: 0, vaultKills: 0,
      squadId: null, createdAt: Date.now(), lastSeen: Date.now(), totalPlaySec: 0,
    };
    _scheduleSave(email);
  }
  return accounts[email];
}

function getAccount(email) {
  if (!_validEmail(email)) return null;
  return accounts[email.toLowerCase().trim()] || null;
}

function hashPin(pin) { return _hashPin(pin); }
function setPin(email, pin) {
  const a = getAccount(email); if (!a) return false;
  a.pinHash = _hashPin(pin); _scheduleSave(a.email); return true;
}
function checkPin(email, pin) {
  const a = getAccount(email); if (!a) return false;
  if (!a.pinHash) return true;
  return _verifyPin(pin, a.pinHash);
}
function hasPin(email) { const a = getAccount(email); return !!(a && a.pinHash); }

function saveAccount(email) {
  const a = accounts[email]; if (a) { a.lastSeen = Date.now(); _scheduleSave(email); }
}

function adjustCoins(email, delta) {
  const a = accounts[email]; if (!a) return false;
  a.coins = Math.max(0, (a.coins || 0) + delta);
  _scheduleSave(email);
  return a.coins;
}

function updateProfile(email, patch) {
  const a = accounts[email]; if (!a) return false;
  if (patch.name) a.name = String(patch.name).slice(0,16).replace(/[<>]/g,'');
  if (patch.bio !== undefined) a.profile.bio = String(patch.bio).slice(0,120).replace(/[<>]/g,'');
  if (patch.gear && ['none','visor','skimask','bandana'].includes(patch.gear)) a.profile.gear = patch.gear;
  _scheduleSave(email);
  return true;
}

function purchaseItem(email, itemId, item) {
  const a = accounts[email]; if (!a) return {ok:false, msg:'no account'};
  if (a.owned.includes(itemId)) return {ok:false, msg:'already owned'};
  if (item.unlockOnly) return {ok:false, msg:'not for sale'};
  if (a.coins < item.price) return {ok:false, msg:'not enough coins'};
  a.coins -= item.price; a.owned.push(itemId);
  _scheduleSave(email);
  return {ok:true, coins:a.coins, owned:a.owned};
}

function equipItem(email, itemId, slot) {
  const a = accounts[email]; if (!a) return false;
  if (itemId && !a.owned.includes(itemId)) return false;
  if (!['gunSkin','head','body','cloak'].includes(slot)) return false;
  a.equipped[slot] = itemId || null;
  _scheduleSave(email);
  return true;
}

function unlockItem(email, itemId) {
  const a = accounts[email]; if (!a) return false;
  if (!a.owned.includes(itemId)) { a.owned.push(itemId); _scheduleSave(email); }
  return true;
}

function incrementStat(email, key, n) {
  const a = accounts[email]; if (!a) return;
  a[key] = (a[key] || 0) + n;
  _scheduleSave(email);
}

function getTopByWins(limit) {
  return Object.values(accounts)
    .filter(a => (a.wins || 0) > 0 && a.name)
    .sort((x, y) => (y.wins || 0) - (x.wins || 0))
    .slice(0, limit || 3)
    .map(a => ({ name: a.name, wins: a.wins || 0 }));
}

// ── Squads ──
function createSquad(ownerEmail, name) {
  const a = accounts[ownerEmail]; if (!a) return {ok:false, msg:'no account'};
  if (a.squadId) return {ok:false, msg:'already in a squad'};
  const safe = String(name||'').slice(0,16).replace(/[<>]/g,'').trim();
  if (!safe) return {ok:false, msg:'name required'};
  const taken = Object.values(squads).some(s => s.name.toLowerCase() === safe.toLowerCase());
  if (taken) return {ok:false, msg:'that squad name is taken'};
  const id = 'sq_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,6);
  squads[id] = { id, name: safe, owner: ownerEmail, members: [ownerEmail],
    vaultHoldSec: 0, vaultOwnedSince: null, hatUnlocked: false, createdAt: Date.now() };
  a.squadId = id;
  _squadsDirty = true; _scheduleSave(ownerEmail);
  return {ok:true, squad: squads[id]};
}

function joinSquad(email, squadId) {
  const a = accounts[email]; if (!a) return {ok:false, msg:'no account'};
  if (a.squadId) return {ok:false, msg:'already in a squad'};
  const s = squads[squadId]; if (!s) return {ok:false, msg:'squad not found'};
  if (s.members.length >= 10) return {ok:false, msg:'squad full'};
  s.members.push(email); a.squadId = squadId;
  _squadsDirty = true; _scheduleSave(email);
  return {ok:true, squad:s};
}

function leaveSquad(email) {
  const a = accounts[email]; if (!a || !a.squadId) return false;
  const s = squads[a.squadId];
  if (s) {
    s.members = s.members.filter(m => m !== email);
    if (s.members.length === 0) delete squads[a.squadId];
    else if (s.owner === email) s.owner = s.members[0];
  }
  a.squadId = null;
  _squadsDirty = true; _scheduleSave(email);
  return true;
}

function getSquad(squadId) { return squads[squadId] || null; }
function getAllSquads() { return Object.values(squads); }

function addVaultHoldTime(squadId, seconds) {
  const s = squads[squadId]; if (!s) return;
  s.vaultHoldSec += seconds;
  if (!s.hatUnlocked && s.vaultHoldSec >= 300 * 3600) {
    s.hatUnlocked = true;
    for (const memEmail of s.members) unlockItem(memEmail, 'hat_vault');
  }
  _squadsDirty = true; _scheduleSave();
}

function setVaultOwner(squadId) {
  for (const id in squads) {
    if (squads[id].vaultOwnedSince) {
      const sec = (Date.now() - squads[id].vaultOwnedSince) / 1000;
      addVaultHoldTime(id, sec);
      squads[id].vaultOwnedSince = null;
    }
  }
  if (squadId && squads[squadId]) squads[squadId].vaultOwnedSince = Date.now();
  _squadsDirty = true; _scheduleSave();
}

function getCurrentVaultOwner() {
  for (const id in squads) if (squads[id].vaultOwnedSince) return squads[id];
  return null;
}

function flushVaultHoldTime() {
  for (const id in squads) {
    if (squads[id].vaultOwnedSince) {
      const sec = (Date.now() - squads[id].vaultOwnedSince) / 1000;
      if (sec >= 30) { addVaultHoldTime(id, sec); squads[id].vaultOwnedSince = Date.now(); }
    }
  }
}

module.exports = {
  init,
  getOrCreateAccount, getAccount, saveAccount,
  setPin, checkPin, hasPin, hashPin,
  adjustCoins, updateProfile,
  purchaseItem, equipItem, unlockItem, incrementStat, getTopByWins, flushNow,
  createSquad, joinSquad, leaveSquad, getSquad, getAllSquads,
  setVaultOwner, getCurrentVaultOwner, addVaultHoldTime, flushVaultHoldTime,
};
