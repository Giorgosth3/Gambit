// Gambit backend: Firebase (Google / guest sign-in + Firestore).
// Data layout (see firestore.rules):
//   gambit_users/{uid}        private progress, owner only
//   gambit_profiles/{uid}     public profile {username}
//   gambit_usernames/{lower}  {uid, username} keeps usernames unique
//   gambit_matches/{CODE}     online games between two players
const V = "12.19.0";
const base = `https://www.gstatic.com/firebasejs/${V}/`;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");

export async function firebaseBackend(config) {
  const { initializeApp } = await import(base + "firebase-app.js");
  const A = await import(base + "firebase-auth.js");
  const F = await import(base + "firebase-firestore.js");
  const app = initializeApp(config);
  const auth = A.getAuth(app);
  let db;
  try { db = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) }); }
  catch (e) { db = F.getFirestore(app); }
  const provider = new A.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const me = u => u ? { uid: u.uid, name: u.displayName || "", email: u.email || (u.providerData.find(p => p.email) || {}).email || "", guest: u.isAnonymous } : null;
  const M = id => F.doc(db, "gambit_matches", id);
  const toObj = s => s.exists() ? { id: s.id, ...s.data() } : null;
  return {
    real: true,
    onUser(cb) { return A.onAuthStateChanged(auth, u => cb(me(u))); },
    // Pop-up sign-in only: the redirect method breaks on iPhones when the app and sign-in domain differ.
    async google() {
      try { await A.signInWithPopup(auth, provider); }
      catch (e) { const c = e && e.code || ""; if (/popup-closed|cancelled-popup/.test(c)) return; throw e; }
    },
    guest() { return A.signInAnonymously(auth); },
    async linkGoogle() {
      try { await A.linkWithPopup(auth.currentUser, provider); await auth.currentUser.reload(); return me(auth.currentUser); }
      catch (e) { const c = e && e.code || ""; if (/popup-closed|cancelled-popup/.test(c)) return null; throw e; }
    },
    signOut() { return A.signOut(auth); },
    async loadPrivate(uid) { const s = await F.getDoc(F.doc(db, "gambit_users", uid)); return s.exists() ? s.data().p || null : null; },
    savePrivate(uid, p) { return F.setDoc(F.doc(db, "gambit_users", uid), { p, updated: F.serverTimestamp() }); },
    async profile(uid) { const s = await F.getDoc(F.doc(db, "gambit_profiles", uid)); return s.exists() ? s.data() : null; },
    async lookup(name) { const s = await F.getDoc(F.doc(db, "gambit_usernames", name.toLowerCase())); return s.exists() ? s.data() : null; },
    async claim(uid, username, old) {
      const low = username.toLowerCase();
      await F.runTransaction(db, async tx => {
        const ref = F.doc(db, "gambit_usernames", low), s = await tx.get(ref);
        if (s.exists() && s.data().uid !== uid) { const e = new Error("taken"); e.code = "taken"; throw e; }
        tx.set(ref, { uid, username });
        if (old && old !== low) tx.delete(F.doc(db, "gambit_usernames", old));
        tx.set(F.doc(db, "gambit_profiles", uid), { username });
      });
    },
    async createMatch(data) {
      for (let i = 0; i < 6; i++) {
        const id = newCode();
        try {
          await F.runTransaction(db, async tx => {
            const s = await tx.get(M(id));
            if (s.exists()) { const e = new Error("exists"); e.code = "exists"; throw e; }
            tx.set(M(id), { ...data, created: F.serverTimestamp(), updated: F.serverTimestamp() });
          });
          return id;
        } catch (e) { if (e.code !== "exists") throw e; }
      }
      throw new Error("Couldn't create a game code. Try again.");
    },
    async getMatch(id) { return toObj(await F.getDoc(M(id))); },
    async joinMatch(id, uid, name) {
      return F.runTransaction(db, async tx => {
        const s = await tx.get(M(id));
        if (!s.exists()) { const e = new Error("nogame"); e.code = "nogame"; throw e; }
        const d = s.data();
        if (d.players.includes(uid)) return { id, ...d };
        if (d.status !== "waiting") { const e = new Error("full"); e.code = "full"; throw e; }
        if (d.invite && d.invite !== uid) { const e = new Error("private"); e.code = "private"; throw e; }
        const upd = { players: [...d.players, uid], status: "active", updated: F.serverTimestamp() };
        if (d.white) { upd.black = uid; upd.bName = name; } else { upd.white = uid; upd.wName = name; }
        tx.update(M(id), upd);
        return { id, ...d, ...upd };
      });
    },
    // Adds one move. Refuses if someone else moved first, so both phones stay in step.
    pushMove(id, uid, uci, extra) {
      return F.runTransaction(db, async tx => {
        const s = await tx.get(M(id)); const d = s.data();
        if (d.status !== "active") { const e = new Error("over"); e.code = "over"; throw e; }
        const turn = d.uci.length % 2 === 0 ? d.white : d.black;
        if (turn !== uid || uci.length !== d.uci.length + 1) { const e = new Error("stale"); e.code = "stale"; throw e; }
        tx.update(M(id), { uci, ...extra, drawOffer: null, updated: F.serverTimestamp() });
      });
    },
    updateMatch(id, fields) { return F.updateDoc(M(id), { ...fields, updated: F.serverTimestamp() }); },
    deleteMatch(id) { return F.deleteDoc(M(id)); },
    watchMatch(id, cb) { return F.onSnapshot(M(id), s => cb(toObj(s))); },
    // Games I'm in, plus challenges sent to me.
    watchMine(uid, cb) {
      let a = [], b = [];
      const out = () => { const m = new Map(); [...a, ...b].forEach(x => m.set(x.id, x)); cb([...m.values()]); };
      const col = F.collection(db, "gambit_matches");
      const u1 = F.onSnapshot(F.query(col, F.where("players", "array-contains", uid)), s => { a = s.docs.map(d => ({ id: d.id, ...d.data() })); out(); });
      const u2 = F.onSnapshot(F.query(col, F.where("invite", "==", uid)), s => { b = s.docs.map(d => ({ id: d.id, ...d.data() })); out(); });
      return () => { u1(); u2(); };
    }
  };
}

// A stand-in backend for testing on one computer (open the app with ?mock=1 in two tabs).
export function mockBackend() {
  const K = "gambit-mock-db";
  const read = () => { try { return JSON.parse(localStorage.getItem(K)) || { profiles: {}, names: {}, priv: {}, matches: {} }; } catch (e) { return { profiles: {}, names: {}, priv: {}, matches: {} }; } };
  const write = d => { localStorage.setItem(K, JSON.stringify(d)); fire(); };
  const subs = new Set(); const fire = () => subs.forEach(f => f());
  addEventListener("storage", e => { if (e.key === K) fire(); });
  let user = null; try { user = JSON.parse(sessionStorage.getItem("gambit-mock-user")); } catch (e) {}
  const users = new Set();
  const setUser = u => { user = u; sessionStorage.setItem("gambit-mock-user", JSON.stringify(u)); users.forEach(cb => cb(u)); };
  const err = c => { const e = new Error(c); e.code = c; return e; };
  return {
    real: false,
    onUser(cb) { users.add(cb); setTimeout(() => cb(user), 0); return () => users.delete(cb); },
    async google() { setUser({ uid: "u" + Math.random().toString(36).slice(2, 8), name: "Test Player", email: "test@example.com", guest: false }); },
    async guest() { setUser({ uid: "g" + Math.random().toString(36).slice(2, 8), name: "", email: "", guest: true }); },
    async linkGoogle() { setUser({ ...user, guest: false, name: "Test Player", email: "test@example.com" }); return user; },
    async signOut() { setUser(null); },
    async loadPrivate(uid) { return read().priv[uid] || null; },
    async savePrivate(uid, p) { const d = read(); d.priv[uid] = p; write(d); },
    async profile(uid) { return read().profiles[uid] || null; },
    async lookup(name) { return read().names[name.toLowerCase()] || null; },
    async claim(uid, username, old) { const d = read(), low = username.toLowerCase(); if (d.names[low] && d.names[low].uid !== uid) throw err("taken"); d.names[low] = { uid, username }; if (old && old !== low) delete d.names[old]; d.profiles[uid] = { username }; write(d); },
    async createMatch(data) { const d = read(); let id; do { id = newCode(); } while (d.matches[id]); d.matches[id] = { ...data }; write(d); return id; },
    async getMatch(id) { const m = read().matches[id]; return m ? { id, ...m } : null; },
    async joinMatch(id, uid, name) { const d = read(), m = d.matches[id]; if (!m) throw err("nogame"); if (m.players.includes(uid)) return { id, ...m }; if (m.status !== "waiting") throw err("full"); if (m.invite && m.invite !== uid) throw err("private");
      m.players.push(uid); m.status = "active"; if (m.white) { m.black = uid; m.bName = name; } else { m.white = uid; m.wName = name; } write(d); return { id, ...m }; },
    async pushMove(id, uid, uci, extra) { const d = read(), m = d.matches[id]; if (m.status !== "active") throw err("over"); const turn = m.uci.length % 2 === 0 ? m.white : m.black; if (turn !== uid || uci.length !== m.uci.length + 1) throw err("stale"); Object.assign(m, { uci, ...extra, drawOffer: null }); write(d); },
    async updateMatch(id, f) { const d = read(); Object.assign(d.matches[id], f); write(d); },
    async deleteMatch(id) { const d = read(); delete d.matches[id]; write(d); },
    watchMatch(id, cb) { const f = () => { const m = read().matches[id]; cb(m ? { id, ...m } : null); }; subs.add(f); f(); return () => subs.delete(f); },
    watchMine(uid, cb) { const f = () => { const ms = read().matches; cb(Object.entries(ms).filter(([, m]) => m.players.includes(uid) || m.invite === uid).map(([id, m]) => ({ id, ...m }))); }; subs.add(f); f(); return () => subs.delete(f); }
  };
}
