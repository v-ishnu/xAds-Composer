const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

// Ensure deterministic test env before loading modules
process.env.ENCRYPTION_KEY =
  process.env.ENCRYPTION_KEY ||
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.X_CLIENT_ID = "test_client_id_123";
process.env.X_CLIENT_SECRET = "test_client_secret_456";
process.env.X_CALLBACK_URL = "http://localhost:3000/api/x-accounts/callback";
process.env.X_REDIRECT_URI = "http://localhost:3000/api/x-accounts/callback";
process.env.X_OAUTH_SCOPES = "users.read tweet.read tweet.write offline.access";

const axios = require("axios");
const xApiV2 = require("../services/xApiV2");
const OAuthState = require("../models/oauthState");
const ConnectedXAccount = require("../models/connectedXAccount");
const AdvertisingAccount = require("../models/advertisingAccount");
const User = require("../models/user");
const AuditLog = require("../models/auditLog");
const xAccountsController = require("../controller/xAccounts");

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    redirectUrl: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    redirect(url) {
      this.statusCode = 302;
      this.redirectUrl = url;
      return this;
    },
  };
}

function createMockReq({ user, query = {}, session = {} } = {}) {
  return {
    user,
    query,
    ip: "127.0.0.1",
    headers: { "user-agent": "node-test" },
    session: {
      ...session,
      save(cb) {
        if (cb) cb();
      },
    },
  };
}

function setupInMemoryStores() {
  const oauthStates = new Map();
  const connectedAccounts = [];

  const orig = {
    oauthCreate: OAuthState.create,
    oauthFindOne: OAuthState.findOne,
    oauthFindOneAndUpdate: OAuthState.findOneAndUpdate,
    accFindOne: ConnectedXAccount.findOne,
    accSave: ConnectedXAccount.prototype.save,
    adFindOneAndUpdate: AdvertisingAccount.findOneAndUpdate,
    userFindById: User.findById,
    auditCreate: AuditLog.create,
    axiosPost: axios.post,
    axiosGet: axios.get,
  };

  OAuthState.create = async (doc) => {
    const rec = { _id: `state_${oauthStates.size + 1}`, ...doc };
    oauthStates.set(doc.state, rec);
    return rec;
  };

  OAuthState.findOne = async ({ state }) => oauthStates.get(state) || null;

  OAuthState.findOneAndUpdate = async ({ _id, used }, update) => {
    for (const rec of oauthStates.values()) {
      if (rec._id === _id && rec.used === used) {
        Object.assign(rec, update.$set);
        return rec;
      }
    }
    return null;
  };

  ConnectedXAccount.findOne = async ({ userId, xUserId }) => {
    return (
      connectedAccounts.find(
        (a) => String(a.userId) === String(userId) && a.xUserId === xUserId
      ) || null
    );
  };

  ConnectedXAccount.prototype.save = async function () {
    const existingIdx = connectedAccounts.findIndex(
      (a) => String(a._id) === String(this._id)
    );
    if (existingIdx >= 0) connectedAccounts[existingIdx] = this;
    else connectedAccounts.push(this);
    return this;
  };

  AdvertisingAccount.findOneAndUpdate = async () => ({});
  AuditLog.create = async () => ({});

  const restore = () => {
    OAuthState.create = orig.oauthCreate;
    OAuthState.findOne = orig.oauthFindOne;
    OAuthState.findOneAndUpdate = orig.oauthFindOneAndUpdate;
    ConnectedXAccount.findOne = orig.accFindOne;
    ConnectedXAccount.prototype.save = orig.accSave;
    AdvertisingAccount.findOneAndUpdate = orig.adFindOneAndUpdate;
    User.findById = orig.userFindById;
    AuditLog.create = orig.auditCreate;
    axios.post = orig.axiosPost;
    axios.get = orig.axiosGet;
  };

  return { oauthStates, connectedAccounts, restore };
}

test("1. PKCE challenge uses SHA-256 and matches verifier (RFC 7636)", () => {
  const { verifier, challenge } = xApiV2.generatePkcePair();
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.match(verifier, /^[A-Za-z0-9_-]+$/);
  assert.match(challenge, /^[A-Za-z0-9_-]+$/);

  const expectedChallenge = crypto
    .createHash("sha256")
    .update(verifier)
    .digest("base64url");
  assert.equal(challenge, expectedChallenge);
});

test("2. State generation uses crypto base64url (non-predictable, URL-safe)", () => {
  const s1 = xApiV2.generateState();
  const s2 = xApiV2.generateState();
  assert.notEqual(s1, s2);
  assert.ok(s1.length >= 32);
  assert.match(s1, /^[A-Za-z0-9_-]+$/);
});

test("3. Authorization URL uses official X endpoint, %20-encoded scopes, and exact callback URL", () => {
  const { challenge } = xApiV2.generatePkcePair();
  const state = xApiV2.generateState();
  const urlStr = xApiV2.getAuthorizationUrl(state, challenge);

  assert.ok(urlStr.startsWith("https://x.com/i/oauth2/authorize?"));
  assert.ok(
    urlStr.includes("scope=users.read%20tweet.read%20tweet.write%20offline.access"),
    "Scopes must be %20-encoded"
  );
  assert.ok(!urlStr.includes("+"), "Must not use + encoding in authorization query");

  const parsed = new URL(urlStr);
  assert.equal(parsed.searchParams.get("response_type"), "code");
  assert.equal(parsed.searchParams.get("client_id"), "test_client_id_123");
  assert.equal(
    parsed.searchParams.get("redirect_uri"),
    "http://localhost:3000/api/x-accounts/callback"
  );
  assert.equal(
    parsed.searchParams.get("scope"),
    "users.read tweet.read tweet.write offline.access"
  );
  assert.equal(parsed.searchParams.get("state"), state);
  assert.equal(parsed.searchParams.get("code_challenge"), challenge);
  assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
});

test("4. Invalid application configuration & invalid scopes throw clear errors", () => {
  const prevId = process.env.X_CLIENT_ID;
  delete process.env.X_CLIENT_ID;
  assert.throws(
    () => xApiV2.getAuthorizationUrl("state123", "chal123"),
    /X_CLIENT_ID is not configured/
  );
  process.env.X_CLIENT_ID = prevId;

  assert.throws(
    () => xApiV2.getAuthorizationUrl("state123", "chal123", null, []),
    /X_CLIENT_ID|At least one OAuth 2.0 scope|required/
  );
});

test("5. Callback URL is never silently normalized (trailing slash preserved)", () => {
  const withSlash = xApiV2.getRedirectUri("http://localhost:3000/api/x-accounts/callback/");
  assert.equal(withSlash, "http://localhost:3000/api/x-accounts/callback/");
});

test("6. Confidential vs Public client auth mode & invalid client ID / PKCE / callback handling", async () => {
  const origPost = axios.post;
  let capturedRequest = null;

  axios.post = async (url, data, config) => {
    capturedRequest = { url, data, config };
    return {
      data: {
        access_token: "acc_tok",
        refresh_token: "ref_tok",
        expires_in: 7200,
        scope: "users.read tweet.read tweet.write offline.access",
      },
    };
  };

  // Confidential client uses Basic Auth
  process.env.X_CLIENT_SECRET = "test_client_secret_456";
  await xApiV2.exchangeCodeForTokens("auth_code_1", "verifier_1");
  assert.equal(capturedRequest.url, "https://api.x.com/2/oauth2/token");
  assert.ok(capturedRequest.config.headers.Authorization.startsWith("Basic "));
  assert.ok(!capturedRequest.data.includes("client_id="));

  // Public client omits Basic Auth and sends client_id in body
  delete process.env.X_CLIENT_SECRET;
  await xApiV2.exchangeCodeForTokens("auth_code_1", "verifier_1");
  assert.equal(capturedRequest.config.headers.Authorization, undefined);
  assert.ok(capturedRequest.data.includes("client_id=test_client_id_123"));

  // Restore secret & test X 401/400 error propagation (incorrect client ID, invalid PKCE, mismatched callback)
  process.env.X_CLIENT_SECRET = "test_client_secret_456";
  axios.post = async () => {
    const err = new Error("Request failed");
    err.response = {
      status: 400,
      data: { error: "invalid_grant", error_description: "Invalid code_verifier or redirect_uri" },
    };
    throw err;
  };

  await assert.rejects(
    () => xApiV2.exchangeCodeForTokens("bad_code", "wrong_verifier"),
    /X OAuth Token Exchange Error \(400\): Invalid code_verifier or redirect_uri/
  );

  axios.post = origPost;
});

test("7. Full OAuth flow: successful authorization & multiple X accounts per user", async () => {
  const { connectedAccounts, restore } = setupInMemoryStores();
  try {
    const user = {
      _id: "user_1",
      email: "admin@xcomposer.local",
      status: "active",
      role: "super_admin",
      activeConnectedXAccountId: null,
      save: async () => user,
    };

    // Mock X API token + users/me + ads-api
    let userIndex = 0;
    const profiles = [
      { id: "x_111", username: "brand_one", name: "Brand One", profile_image_url: "https://img/1.png" },
      { id: "x_222", username: "brand_two", name: "Brand Two", profile_image_url: "https://img/2.png" },
    ];

    axios.post = async (url) => {
      assert.equal(url, "https://api.x.com/2/oauth2/token");
      return {
        data: {
          access_token: `access_secret_${userIndex}`,
          refresh_token: `refresh_secret_${userIndex}`,
          expires_in: 7200,
          scope: "users.read tweet.read tweet.write offline.access",
        },
      };
    };

    axios.get = async (url) => {
      if (url.includes("/users/me")) {
        const profile = profiles[userIndex++];
        return { data: { data: profile } };
      }
      return { data: { data: [] } };
    };

    // Connect 2 independent X accounts
    for (let i = 0; i < 2; i++) {
      const startReq = createMockReq({ user });
      const startRes = createMockRes();
      await xAccountsController.startOAuth(startReq, startRes);

      assert.equal(startRes.statusCode, 200);
      assert.equal(startRes.body.success, true);

      const authUrl = new URL(startRes.body.authUrl);
      const state = authUrl.searchParams.get("state");
      assert.equal(startReq.session.oauthState, state);

      const cbReq = createMockReq({
        user,
        query: { code: `valid_code_${i}`, state },
        session: {
          oauthState: startReq.session.oauthState,
          oauthCodeVerifier: startReq.session.oauthCodeVerifier,
        },
      });
      const cbRes = createMockRes();
      await xAccountsController.oauthCallback(cbReq, cbRes);

      assert.equal(cbRes.statusCode, 302);
      assert.equal(
        cbRes.redirectUrl,
        `/dashboard?connected=${profiles[i].username}#accounts`
      );
      assert.equal(cbReq.session.oauthState, null);
      assert.equal(cbReq.session.oauthCodeVerifier, null);
    }

    assert.equal(connectedAccounts.length, 2);
    assert.equal(connectedAccounts[0].username, "brand_one");
    assert.equal(connectedAccounts[1].username, "brand_two");
    assert.equal(connectedAccounts[0].getDecryptedAccessToken(), "access_secret_0");
    assert.equal(connectedAccounts[1].getDecryptedAccessToken(), "access_secret_1");
    assert.equal(connectedAccounts[0].toJSON().encryptedAccessToken, undefined);
  } finally {
    restore();
  }
});

test("8. Security & failure flows: invalid state, missing session state, expired state, replay, denial, token error, identity error", async () => {
  const { oauthStates, restore } = setupInMemoryStores();
  try {
    const user = { _id: "user_1", email: "admin@xcomposer.local", status: "active" };

    // A. User denial
    {
      const req = createMockReq({
        user,
        query: { error: "access_denied", state: "abc" },
        session: { oauthState: "abc", oauthCodeVerifier: "ver" },
      });
      const res = createMockRes();
      await xAccountsController.oauthCallback(req, res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.redirectUrl.includes("Authorization%20was%20cancelled%20by%20user"));
      assert.equal(req.session.oauthState, null);
    }

    // B. Missing session state (e.g. localhost vs 127.0.0.1 or CSRF)
    {
      const req = createMockReq({
        user,
        query: { code: "c1", state: "some_state" },
        session: {},
      });
      const res = createMockRes();
      await xAccountsController.oauthCallback(req, res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.redirectUrl.includes("session%20state%20was%20missing"));
    }

    // C. Mismatched session state (CSRF)
    {
      const req = createMockReq({
        user,
        query: { code: "c1", state: "attacker_state" },
        session: { oauthState: "victim_state" },
      });
      const res = createMockRes();
      await xAccountsController.oauthCallback(req, res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.redirectUrl.includes("session%20mismatch"));
    }

    // D. Expired state
    {
      oauthStates.set("expired_state", {
        _id: "exp_1",
        state: "expired_state",
        codeVerifier: "ver_1",
        userId: "user_1",
        redirectUri: "http://localhost:3000/api/x-accounts/callback",
        used: false,
        expiresAt: new Date(Date.now() - 10000),
      });
      const req = createMockReq({
        user,
        query: { code: "c1", state: "expired_state" },
        session: { oauthState: "expired_state" },
      });
      const res = createMockRes();
      await xAccountsController.oauthCallback(req, res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.redirectUrl.includes("expired"));
    }

    // E. Replay attack (already used state)
    {
      oauthStates.set("used_state", {
        _id: "used_1",
        state: "used_state",
        codeVerifier: "ver_1",
        userId: "user_1",
        redirectUri: "http://localhost:3000/api/x-accounts/callback",
        used: true,
        expiresAt: new Date(Date.now() + 60000),
      });
      const req = createMockReq({
        user,
        query: { code: "c1", state: "used_state" },
        session: { oauthState: "used_state" },
      });
      const res = createMockRes();
      await xAccountsController.oauthCallback(req, res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.redirectUrl.includes("already%20been%20used"));
    }

    // F. Token exchange failure
    {
      oauthStates.set("tok_fail_state", {
        _id: "tf_1",
        state: "tok_fail_state",
        codeVerifier: "ver_1",
        userId: "user_1",
        redirectUri: "http://localhost:3000/api/x-accounts/callback",
        used: false,
        expiresAt: new Date(Date.now() + 60000),
      });
      axios.post = async () => {
        const err = new Error("Bad Request");
        err.response = { status: 400, data: { error: "invalid_grant", error_description: "Authorization code expired" } };
        throw err;
      };
      const req = createMockReq({
        user,
        query: { code: "bad_code", state: "tok_fail_state" },
        session: { oauthState: "tok_fail_state", oauthCodeVerifier: "ver_1" },
      });
      const res = createMockRes();
      await xAccountsController.oauthCallback(req, res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.redirectUrl.includes("Authorization%20code%20expired"));
    }

    // G. Identity verification (/2/users/me) failure
    {
      oauthStates.set("id_fail_state", {
        _id: "idf_1",
        state: "id_fail_state",
        codeVerifier: "ver_1",
        userId: "user_1",
        redirectUri: "http://localhost:3000/api/x-accounts/callback",
        used: false,
        expiresAt: new Date(Date.now() + 60000),
      });
      axios.post = async () => ({
        data: { access_token: "tok", refresh_token: "ref", expires_in: 7200, scope: "users.read" },
      });
      axios.get = async () => {
        const err = new Error("Forbidden");
        err.response = { status: 403, data: { detail: "Client Forbidden" } };
        throw err;
      };
      const req = createMockReq({
        user,
        query: { code: "good_code", state: "id_fail_state" },
        session: { oauthState: "id_fail_state", oauthCodeVerifier: "ver_1" },
      });
      const res = createMockRes();
      await xAccountsController.oauthCallback(req, res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.redirectUrl.includes("Client%20Forbidden"));
    }
  } finally {
    restore();
  }
});
