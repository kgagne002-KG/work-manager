// supabaseClient.js
// Uses Supabase JS UMD loaded in index.html (window.supabase)

const CFG_URL_KEY = "wm_sb_url";
const CFG_KEY_KEY = "wm_sb_key";

// Singleton Supabase client to avoid "Multiple GoTrueClient instances" issues. [1](https://www.youtube.com/watch?v=vL50P4ym78Q)
let _client = null;
let _currentUrl = null;
let _currentKey = null;

export function getSupabaseConfig() {
  return {
    url: localStorage.getItem(CFG_URL_KEY) || "",
    key: localStorage.getItem(CFG_KEY_KEY) || "",
  };
}

export function setSupabaseConfig(url, key) {
  const nextUrl = (url || "").trim();
  const nextKey = (key || "").trim();

  localStorage.setItem(CFG_URL_KEY, nextUrl);
  localStorage.setItem(CFG_KEY_KEY, nextKey);

  // Only reset if config actually changed
  if (_client && (nextUrl !== _currentUrl || nextKey !== _currentKey)) {
    try {
      _client.auth.signOut();
    } catch {}
    _client = null;
  }

  _currentUrl = nextUrl;
  _currentKey = nextKey;
}

export function getClient() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return null;

  if (_client) return _client;

  if (!window.supabase?.createClient) {
    throw new Error(
      "Supabase JS not loaded. Check the CDN <script> tag in index.html.",
    );
  }

  const { createClient } = window.supabase;

  // Default options work for SPA OAuth; session is persisted by supabase-js.
  _client = createClient(url, key);
  _currentUrl = url;
  _currentKey = key;

  return _client;
}

export async function getAuthedUserId() {
  const sb = getClient();
  if (!sb) return null;
  const { data, error } = await sb.auth.getUser();
  if (error) return null;
  return data?.user?.id || null;
}

export async function getSession() {
  const sb = getClient();
  if (!sb) return null;
  const { data } = await sb.auth.getSession();
  return data?.session || null;
}

// Password sign-in (ONLY works for users who have an email/password identity).
// Supabase may return a generic error that does not distinguish wrong password vs no account vs wrong provider. [2](https://www.mindstick.com/interview/34335/can-indexeddb-be-encrypted-for-sensitive-data-how-would-you-do-that)[3](https://github.com/AzamWahid/signup-login-form-local-storage)
export async function signInWithPassword(email, password) {
  const sb = getClient();
  if (!sb)
    throw new Error(
      "Supabase config missing (URL/key). Click Save Config first.",
    );

  const { data, error } = await sb.auth.signInWithPassword({
    email: (email || "").trim(),
    password: password || "",
  });

  if (error) throw error;
  return data;
}

// OAuth sign-in (GitHub)
export async function signInWithGitHubOAuth() {
  const sb = getClient();
  if (!sb)
    throw new Error(
      "Supabase config missing (URL/key). Click Save Config first.",
    );

  // redirectTo must be allowed in Supabase Auth URL Configuration. [2](https://supabase.com/docs/guides/auth/redirect-urls)
  const redirectTo = window.location.origin + window.location.pathname;

  // Ask Supabase for the OAuth URL but don't redirect the whole browser. [1](https://github.com/orgs/supabase/discussions/4487)
  const { data, error } = await sb.auth.signInWithOAuth({
    provider: "github",
    options: {
      redirectTo,
      skipBrowserRedirect: true,
    },
  });

  if (error) throw error;
  if (!data?.url) throw new Error("Supabase did not return an OAuth URL");

  // Open popup
  const w = 520;
  const h = 700;
  const left = window.screenX + (window.outerWidth - w) / 2;
  const top = window.screenY + (window.outerHeight - h) / 2;

  const popup = window.open(
    data.url,
    "supabase_github_oauth",
    `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
  );

  if (!popup) throw new Error("Popup blocked. Allow popups for this site.");

  // Wait for session to appear in this tab
  const start = Date.now();
  return await new Promise((resolve, reject) => {
    const timer = setInterval(async () => {
      try {
        // user closes popup -> stop
        if (popup.closed) {
          clearInterval(timer);
          // One last check for session
          const { data: s } = await sb.auth.getSession();
          if (s?.session) return resolve(s.session);
          return reject(new Error("Popup closed before sign-in completed."));
        }

        // session shows up -> success
        const { data: s } = await sb.auth.getSession();
        if (s?.session) {
          clearInterval(timer);
          try {
            popup.close();
          } catch {}
          return resolve(s.session);
        }

        // timeout
        if (Date.now() - start > 90_000) {
          clearInterval(timer);
          try {
            popup.close();
          } catch {}
          return reject(new Error("OAuth timed out. Try again."));
        }
      } catch (e) {
        clearInterval(timer);
        try {
          popup.close();
        } catch {}
        reject(e);
      }
    }, 800);
  });
}

// Handle OAuth callback if the URL contains ?code=... (PKCE exchange).
// After exchange, we clean the URL.
export async function handleOAuthCallbackIfPresent() {
  const sb = getClient();
  if (!sb) return { handled: false };

  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  const errorDesc = url.searchParams.get("error_description");

  if (errorDesc) {
    return { handled: true, error: new Error(errorDesc) };
  }

  if (!code) return { handled: false };

  // Exchange code for session (works in browser too).
  const { error } = await sb.auth.exchangeCodeForSession(code);
  if (error) return { handled: true, error };

  // Clean URL (remove code and any OAuth params)
  url.searchParams.delete("code");
  url.searchParams.delete("state");
  url.searchParams.delete("error");
  url.searchParams.delete("error_description");
  window.history.replaceState({}, document.title, url.toString());

  return { handled: true };
}

export async function signOut() {
  const sb = getClient();
  if (!sb) return;
  await sb.auth.signOut();
}
