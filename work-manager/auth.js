// auth.js — local 3-user login with encrypted vault (IndexedDB + WebCrypto)

const DB_NAME = "wm_auth_v1";
const DB_VERSION = 1;

const MAX_USERS = 3;
const PBKDF2_ITERS = 310000;
const SALT_LEN = 16;
const IV_LEN = 12;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("users")) {
        db.createObjectStore("users", { keyPath: "username" });
      }
      if (!db.objectStoreNames.contains("vaults")) {
        db.createObjectStore("vaults", { keyPath: "username" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function store(db, name, mode = "readonly") {
  return db.transaction(name, mode).objectStore(name);
}

function b64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}
function unb64(str) {
  return new Uint8Array(
    atob(str)
      .split("")
      .map((c) => c.charCodeAt(0)),
  );
}

async function sha256(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash);
}

async function deriveKeyMaterial(password) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits", "deriveKey"],
  );
}

async function deriveBits(password, salt, iterations = PBKDF2_ITERS) {
  const keyMat = await deriveKeyMaterial(password);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMat,
    256,
  );
  return new Uint8Array(bits);
}

async function deriveAesKey(password, salt, iterations = PBKDF2_ITERS) {
  const keyMat = await deriveKeyMaterial(password);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMat,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptJson(aesKey, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const data = new TextEncoder().encode(JSON.stringify(obj));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, data);
  return { iv: b64(iv), ciphertext: b64(new Uint8Array(ct)) };
}

async function decryptJson(aesKey, payload) {
  const iv = unb64(payload.iv);
  const ct = unb64(payload.ciphertext);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ct);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(pt)));
}

export async function listUsers() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = store(db, "users").getAll();
    req.onsuccess = () => resolve(req.result.map((u) => u.username));
    req.onerror = () => reject(req.error);
  });
}

export async function canCreateUser() {
  const users = await listUsers();
  return users.length < MAX_USERS;
}

export async function registerUser(username, password) {
  username = username.trim().toLowerCase();
  if (!username) throw new Error("Username required");

  const db = await openDB();

  const existing = await new Promise((resolve, reject) => {
    const req = store(db, "users").get(username);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  if (existing) throw new Error("User already exists");

  const users = await listUsers();
  if (users.length >= MAX_USERS) throw new Error("User limit reached (3)");

  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const bits = await deriveBits(password, salt, PBKDF2_ITERS);
  const verifier = await sha256(bits);

  const userRecord = {
    username,
    salt: b64(salt),
    iterations: PBKDF2_ITERS,
    verifier: b64(verifier),
    createdAt: Date.now(),
  };

  await new Promise((resolve, reject) => {
    const req = store(db, "users", "readwrite").put(userRecord);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });

  // Create initial vault
  const aesKey = await deriveAesKey(password, salt, PBKDF2_ITERS);
  const emptyState = {
    meta: { changes: [], lastExportAt: null },
    projects: [
      {
        id: "inbox",
        name: "Inbox",
        owner: "",
        goal: "Unsorted work",
        createdAt: Date.now(),
      },
    ],
    tasks: [],
    notes: [],
  };
  const enc = await encryptJson(aesKey, emptyState);

  await new Promise((resolve, reject) => {
    const req = store(db, "vaults", "readwrite").put({
      username,
      ...enc,
      updatedAt: Date.now(),
    });
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });

  return true;
}

export async function loginUser(username, password) {
  username = username.trim().toLowerCase();
  const db = await openDB();

  const user = await new Promise((resolve, reject) => {
    const req = store(db, "users").get(username);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  if (!user) throw new Error("User not found");

  const salt = unb64(user.salt);
  const bits = await deriveBits(password, salt, user.iterations);
  const verifier = await sha256(bits);

  if (b64(verifier) !== user.verifier) throw new Error("Invalid password");

  const aesKey = await deriveAesKey(password, salt, user.iterations);

  const vault = await new Promise((resolve, reject) => {
    const req = store(db, "vaults").get(username);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  if (!vault) throw new Error("Vault missing");

  const state = await decryptJson(aesKey, vault);
  return { username, aesKey, state };
}

export async function saveVault(username, aesKey, state) {
  const db = await openDB();
  const enc = await encryptJson(aesKey, state);
  await new Promise((resolve, reject) => {
    const req = store(db, "vaults", "readwrite").put({
      username,
      ...enc,
      updatedAt: Date.now(),
    });
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export async function resetVault(username, aesKey) {
  const db = await openDB();
  const fresh = {
    meta: { changes: [], lastExportAt: null },
    projects: [
      {
        id: "inbox",
        name: "Inbox",
        owner: "",
        goal: "Unsorted work",
        createdAt: Date.now(),
      },
    ],
    tasks: [],
    notes: [],
  };
  const enc = await encryptJson(aesKey, fresh);
  await new Promise((resolve, reject) => {
    const req = store(db, "vaults", "readwrite").put({
      username,
      ...enc,
      updatedAt: Date.now(),
    });
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
  return fresh;
}
