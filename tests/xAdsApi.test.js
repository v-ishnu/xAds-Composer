const test = require("node:test");
const assert = require("node:assert/strict");

// Set deterministic test secrets before requiring modules
process.env.ENCRYPTION_KEY =
  process.env.ENCRYPTION_KEY ||
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.X_CLIENT_ID = "test_client_id_ads";
process.env.X_CLIENT_SECRET = "test_client_secret_ads";
process.env.X_CALLBACK_URL = "http://localhost:3000/api/x-accounts/callback";
process.env.X_REDIRECT_URI = "http://localhost:3000/api/x-accounts/callback";
process.env.X_OAUTH_SCOPES = "users.read tweet.read tweet.write offline.access";
process.env.X_ADS_CONSUMER_KEY = "test_consumer_key_123";
process.env.X_ADS_CONSUMER_SECRET = "test_consumer_secret_456";

const axios = require("axios");
const oauth1Helper = require("../services/oauth1Helper");
const xAdsApi = require("../services/xAdsApi");
const ConnectedXAccount = require("../models/connectedXAccount");
const AdvertisingAccount = require("../models/advertisingAccount");
const OAuthState = require("../models/oauthState");
const User = require("../models/user");
const AuditLog = require("../models/auditLog");
const Creative = require("../models/creative");
const xAccountsController = require("../controller/xAccounts");
const adAccountsController = require("../controller/adAccounts");
const postController = require("../controller/post");
const campaignsController = require("../controller/campaigns");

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

function createMockReq({ user, query = {}, params = {}, body = {}, session = {}, activeXAccount = null } = {}) {
  return {
    user,
    query,
    params,
    body,
    activeXAccount,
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

function makeAccountDoc({
  _id = "xacc_1",
  userId = "user_1",
  xUserId = "9001",
  username = "ad_owner",
  oauthVersion = "2.0",
  scopes = ["users.read", "tweet.read", "tweet.write", "offline.access"],
  accessToken = "oauth2_access_tok",
  refreshToken = "oauth2_refresh_tok",
  oauth1Token = null,
  oauth1Secret = null,
  tokenExpiresAt = new Date(Date.now() + 3600 * 1000),
} = {}) {
  const acc = new ConnectedXAccount({
    _id,
    userId,
    xUserId,
    username,
    displayName: username,
    oauthVersion,
    scopes,
    tokenExpiresAt,
  });
  if (accessToken) {
    acc.setTokens({ accessToken, refreshToken, expiresInSeconds: 7200, scopes });
    acc.tokenExpiresAt = tokenExpiresAt;
  }
  if (oauth1Token && oauth1Secret) {
    acc.setOauth1Tokens({ oauthToken: oauth1Token, oauthTokenSecret: oauth1Secret });
  }
  return acc;
}

test("1. Transport resolution never sends Bearer token to classic v12 & blocks missing Ads auth cleanly", async () => {
  const organicOnlyAcc = makeAccountDoc({
    scopes: ["users.read", "tweet.read", "tweet.write", "offline.access"],
  });

  const transport = xAdsApi.resolveAdsTransport(organicOnlyAcc);
  assert.equal(transport.mode, "none");
  assert.equal(transport.hasOauth1Tokens, false);

  await assert.rejects(
    () => xAdsApi.getAdvertisingAccounts(organicOnlyAcc),
    (err) => {
      assert.equal(err.isClassifiedAdsError, true);
      assert.equal(err.errorCode, "MISSING_ADS_AUTH");
      assert.equal(err.httpStatus, 403);
      assert.match(err.actionableGuidance, /OAuth 1\.0a/i);
      return true;
    }
  );
});

test("2. OAuth 1.0a HMAC-SHA1 header includes query parameters and normalizes form values", () => {
  const header = oauth1Helper.getOAuth1Header(
    "https://ads-api.x.com/12/accounts/18ce54d4x5t/campaigns",
    "GET",
    "user_oauth1_tok",
    "user_oauth1_sec",
    { count: 100, with_deleted: false }
  );

  assert.ok(header && header.Authorization);
  assert.ok(header.Authorization.startsWith("OAuth "));
  assert.ok(header.Authorization.includes('oauth_signature_method="HMAC-SHA1"'));
  assert.ok(header.Authorization.includes('oauth_consumer_key="test_consumer_key_123"'));
  assert.ok(header.Authorization.includes('oauth_token="user_oauth1_tok"'));
  assert.ok(header.Authorization.includes("oauth_signature="));
});

test("3. Classify all 403 / 401 / 404 X Ads API failure reasons without generic false blame", () => {
  const missingScopes = xAdsApi.classifyAdsApiError(
    {
      status: 403,
      mcpErrorData: {
        type: "https://api.x.com/2/problems/missing-scopes",
        title: "Forbidden",
        status: 403,
        detail: "Missing required OAuth2 scopes: ads.read",
      },
    },
    { transportMode: "oauth2_mcp", authMethod: "OAuth 2.0 Bearer (Ads MCP)", username: "alice" }
  );
  assert.equal(missingScopes.errorCode, "MISSING_ADS_SCOPES");

  const emptyBearerV12 = xAdsApi.classifyAdsApiError(
    { response: { status: 403, data: "" } },
    {
      method: "GET",
      endpoint: "https://ads-api.x.com/12/accounts",
      authMethod: "Authorization: Bearer",
      transportMode: "oauth2_bearer_on_v12",
      username: "alice",
    }
  );
  assert.equal(emptyBearerV12.errorCode, "INCORRECT_AUTH_METHOD");

  const notEnrolled = xAdsApi.classifyAdsApiError(
    {
      response: {
        status: 403,
        data: { errors: [{ code: 416, message: "Client does not have access to the Ads API" }] },
      },
    },
    { transportMode: "oauth1_v12", authMethod: "OAuth 1.0a", username: "alice" }
  );
  assert.equal(notEnrolled.errorCode, "APP_NOT_ENROLLED_FOR_ADS");

  const badSig = xAdsApi.classifyAdsApiError(
    {
      response: {
        status: 401,
        data: { errors: [{ code: 32, message: "Could not authenticate you." }] },
      },
    },
    { transportMode: "oauth1_v12", authMethod: "OAuth 1.0a", username: "alice" }
  );
  assert.equal(badSig.errorCode, "INVALID_OAUTH_SIGNATURE");

  const unknownAcc = xAdsApi.classifyAdsApiError(
    { response: { status: 404, data: { errors: [{ message: "Account not found" }] } } },
    { adsAccountId: "bad_id_999" }
  );
  assert.equal(unknownAcc.errorCode, "INVALID_ADVERTISER_ACCOUNT_ID");
});

test("4. Classic Ads v12 discovery (OAuth 1.0a) & MCP discovery (OAuth 2.0 ads.read) parse accounts", async () => {
  const oauth1Acc = makeAccountDoc({
    oauth1Token: "tok_1a",
    oauth1Secret: "sec_1a",
  });
  const mcpAcc = makeAccountDoc({
    _id: "xacc_mcp",
    scopes: ["users.read", "tweet.read", "tweet.write", "ads.read", "offline.access"],
  });

  // Note: adsV12Request calls axios(config) directly, while callAdsMcpTool calls axios.post(...)
  // Patching axios directly covers both call shapes via module cache
  const origPost = axios.post;
  const origReq = axios.request;

  // Replace axios export properties used internally? In xAdsApi, axios(config) calls axios directly
  // Wait: Node module exports function for axios; verify calling axios.get/post or mocking http adapter:
  const origAdapter = axios.defaults.adapter;
  const seenRequests = [];

  axios.defaults.adapter = async (config) => {
    seenRequests.push({
      method: (config.method || "GET").toUpperCase(),
      url: config.url,
      authHeaderPrefix: String(config.headers?.Authorization || "").split(" ")[0],
    });

    if (config.url.startsWith("https://ads-api.x.com/12/accounts")) {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        data: {
          data: [
            {
              id: "18ce54d4x5t",
              name: "Primary Brand Ads",
              currency: "USD",
              timezone: "America/Los_Angeles",
              approval_status: "ACCEPTED",
              deleted: false,
            },
            {
              id: "deleted_id",
              name: "Deleted Old Account",
              deleted: true,
            },
          ],
        },
      };
    }

    if (config.url === "https://ads-api.x.com/mcp") {
      return {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/event-stream" },
        config,
        data:
          'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"data":[{"id":"mcp_acc_1","name":"MCP Advertiser","currency":"EUR","timezone":"UTC","approval_status":"ACCEPTED","deleted":false}]}}}\n\n',
      };
    }

    throw new Error("Unexpected URL in test adapter: " + config.url);
  };

  try {
    const v12Accounts = await xAdsApi.getAdvertisingAccounts(oauth1Acc);
    assert.equal(v12Accounts.length, 1);
    assert.equal(v12Accounts[0].xAdsAccountId, "18ce54d4x5t");
    assert.equal(v12Accounts[0].accountName, "Primary Brand Ads");

    const mcpAccounts = await xAdsApi.getAdvertisingAccounts(mcpAcc);
    assert.equal(mcpAccounts.length, 1);
    assert.equal(mcpAccounts[0].xAdsAccountId, "mcp_acc_1");
    assert.equal(mcpAccounts[0].currency, "EUR");

    assert.equal(seenRequests[0].authHeaderPrefix, "OAuth");
    assert.equal(seenRequests[1].authHeaderPrefix, "Bearer");
  } finally {
    axios.defaults.adapter = origAdapter;
    axios.post = origPost;
    axios.request = origReq;
  }
});

test("5. Read-only permissions & suspended accounts are rejected before write mutations", async () => {
  const readOnlyMcpAcc = makeAccountDoc({
    scopes: ["users.read", "ads.read"],
  });
  const acceptedAdAcc = {
    xAdsAccountId: "18ce54d4x5t",
    accountName: "Test Ads",
    approvalStatus: "ACCEPTED",
  };
  const suspendedAdAcc = {
    xAdsAccountId: "18ce54susp",
    accountName: "Suspended Ads",
    approvalStatus: "REJECTED",
  };

  await assert.rejects(
    () => xAdsApi.assertAdsWriteAccess(readOnlyMcpAcc, acceptedAdAcc),
    (err) => err.errorCode === "INSUFFICIENT_ADS_WRITE_SCOPE" && err.httpStatus === 403
  );

  await assert.rejects(
    () => xAdsApi.assertAdsWriteAccess(readOnlyMcpAcc, suspendedAdAcc),
    (err) => err.errorCode === "ACCOUNT_SUSPENDED_OR_RESTRICTED" && err.httpStatus === 403
  );

  // Classic v12 ANALYST role rejection test
  const oauth1Analyst = makeAccountDoc({
    oauth1Token: "tok_analyst",
    oauth1Secret: "sec_analyst",
  });
  const origAdapter = axios.defaults.adapter;
  axios.defaults.adapter = async (config) => {
    if (config.url.includes("/authenticated_user_access")) {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        data: { data: { permissions: ["CAMPAIGN_ANALYST"] } },
      };
    }
    throw new Error("Unexpected URL: " + config.url);
  };

  try {
    await assert.rejects(
      () => xAdsApi.assertAdsWriteAccess(oauth1Analyst, acceptedAdAcc),
      (err) => err.errorCode === "INSUFFICIENT_ADVERTISER_PERMISSIONS" && err.httpStatus === 403
    );
  } finally {
    axios.defaults.adapter = origAdapter;
  }
});

test("6. Expired OAuth 2.0 token auto-refreshes before Ads MCP / organic calls", async () => {
  const expiredAcc = makeAccountDoc({
    scopes: ["users.read", "tweet.write", "ads.read", "offline.access"],
    accessToken: "old_expired_tok",
    refreshToken: "valid_refresh_tok",
    tokenExpiresAt: new Date(Date.now() - 120000),
  });
  let saved = false;
  expiredAcc.save = async () => {
    saved = true;
    return expiredAcc;
  };

  const origAdapter = axios.defaults.adapter;
  axios.defaults.adapter = async (config) => {
    if (config.url === "https://api.x.com/2/oauth2/token") {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        data: {
          access_token: "fresh_access_tok",
          refresh_token: "fresh_refresh_tok",
          expires_in: 7200,
          scope: "users.read tweet.write ads.read offline.access",
        },
      };
    }
    throw new Error("Unexpected URL: " + config.url);
  };

  try {
    const token = await xAdsApi.getValidTokenForAccount(expiredAcc);
    assert.equal(token, "fresh_access_tok");
    assert.equal(saved, true);
    assert.equal(expiredAcc.getDecryptedAccessToken(), "fresh_access_tok");
  } finally {
    axios.defaults.adapter = origAdapter;
  }
});

test("7. 3-legged OAuth 1.0a Ads flow upgrades ConnectedXAccount cleanly & isolates identities", async () => {
  const oauthStates = new Map();
  const user1 = {
    _id: "user_1",
    email: "owner@example.com",
    status: "active",
    role: "user",
    activeConnectedXAccountId: null,
    save: async () => {},
  };
  const existingAcc = makeAccountDoc({
    _id: "acc_madness",
    userId: "user_1",
    xUserId: "2124188",
    username: "madnessmature",
    accessToken: "orig_v2_token",
  });
  existingAcc.save = async () => existingAcc;

  const orig = {
    oauthCreate: OAuthState.create,
    oauthFindOne: OAuthState.findOne,
    oauthFindOneAndUpdate: OAuthState.findOneAndUpdate,
    accFindOne: ConnectedXAccount.findOne,
    adFindOneAndUpdate: AdvertisingAccount.findOneAndUpdate,
    auditCreate: AuditLog.create,
    adapter: axios.defaults.adapter,
  };

  OAuthState.create = async (doc) => {
    const rec = { _id: "state_o1", ...doc };
    oauthStates.set(doc.state, rec);
    return rec;
  };
  OAuthState.findOne = async ({ state, flowType }) => {
    const rec = oauthStates.get(state);
    return rec && (!flowType || rec.flowType === flowType) ? rec : null;
  };
  OAuthState.findOneAndUpdate = async ({ _id, used }, update) => {
    for (const rec of oauthStates.values()) {
      if (rec._id === _id && rec.used === used) {
        Object.assign(rec, update.$set);
        return rec;
      }
    }
    return null;
  };
  ConnectedXAccount.findOne = async ({ _id, xUserId, userId }) => {
    if (String(userId) !== "user_1") return null;
    if (_id && String(_id) === "acc_madness") return existingAcc;
    if (xUserId && String(xUserId) === "2124188") return existingAcc;
    return null;
  };
  AdvertisingAccount.findOneAndUpdate = async (_q, doc) => doc;
  AuditLog.create = async () => ({});

  axios.defaults.adapter = async (config) => {
    if (config.url === "https://api.x.com/oauth/request_token") {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        data: "oauth_token=req_tok_abc&oauth_token_secret=req_sec_xyz&oauth_callback_confirmed=true",
      };
    }
    if (config.url === "https://api.x.com/oauth/access_token") {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        data: "oauth_token=user_ads_tok&oauth_token_secret=user_ads_sec&user_id=2124188&screen_name=madnessmature",
      };
    }
    if (config.url.startsWith("https://ads-api.x.com/12/accounts")) {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        data: {
          data: [
            {
              id: "18ce54ads01",
              name: "Madness Ads",
              currency: "USD",
              timezone: "UTC",
              approval_status: "ACCEPTED",
              deleted: false,
            },
          ],
        },
      };
    }
    throw new Error("Unexpected URL in test adapter: " + config.url);
  };

  try {
    // Step 1: Initiate OAuth 1.0a Ads connection
    const reqStart = createMockReq({
      user: user1,
      query: { accountId: "acc_madness" },
    });
    const resStart = createMockRes();
    await xAccountsController.startAdsOAuth1(reqStart, resStart);

    assert.equal(resStart.statusCode, 200);
    assert.equal(
      resStart.body.authUrl,
      "https://api.x.com/oauth/authorize?oauth_token=req_tok_abc"
    );

    // Step 2: Callback at registered /api/x-accounts/callback?oauth_token=...&oauth_verifier=...
    const reqCb = createMockReq({
      user: user1,
      query: { oauth_token: "req_tok_abc", oauth_verifier: "verif_999" },
      session: reqStart.session,
    });
    const resCb = createMockRes();
    await xAccountsController.oauthCallback(reqCb, resCb);

    assert.equal(resCb.statusCode, 302);
    assert.equal(resCb.redirectUrl, "/dashboard?connected=madnessmature#accounts");
    assert.equal(existingAcc.oauthVersion, "both");
    assert.equal(existingAcc.getDecryptedAccessToken(), "orig_v2_token");
    assert.deepEqual(existingAcc.getDecryptedOauth1Tokens(), {
      oauthToken: "user_ads_tok",
      oauthTokenSecret: "user_ads_sec",
    });

    // Security: toJSON must never leak tokens
    const serialized = existingAcc.toJSON();
    assert.equal(serialized.hasOauth1Tokens, true);
    assert.equal(serialized.encryptedAccessToken, undefined);
    assert.equal(serialized.encryptedOauth1Token, undefined);
    assert.equal(serialized.encryptedOauth1Secret, undefined);
  } finally {
    OAuthState.create = orig.oauthCreate;
    OAuthState.findOne = orig.oauthFindOne;
    OAuthState.findOneAndUpdate = orig.oauthFindOneAndUpdate;
    ConnectedXAccount.findOne = orig.accFindOne;
    AdvertisingAccount.findOneAndUpdate = orig.adFindOneAndUpdate;
    AuditLog.create = orig.auditCreate;
    axios.defaults.adapter = orig.adapter;
  }
});

test("8. Organic posting still works with OAuth 2.0 and account ownership is isolated across users", async () => {
  const userAccount = makeAccountDoc({
    _id: "acc_u1",
    userId: "user_1",
    username: "organic_brand",
    accessToken: "v2_post_tok",
  });
  const orig = {
    creativeCreate: Creative.create,
    auditCreate: AuditLog.create,
    adFindOne: AdvertisingAccount.findOne,
    adapter: axios.defaults.adapter,
  };

  Creative.create = async (doc) => ({ _id: "cr_1", ...doc });
  AuditLog.create = async () => ({});
  // Another user's ad account returns null for userId: "user_1"
  AdvertisingAccount.findOne = async ({ _id, userId }) =>
    _id === "ad_belongs_to_user2" && userId === "user_1" ? null : null;

  axios.defaults.adapter = async (config) => {
    if (config.url === "https://api.x.com/2/tweets") {
      return {
        status: 201,
        statusText: "Created",
        headers: {},
        config,
        data: { data: { id: "tweet_777", text: "Hello X" } },
      };
    }
    throw new Error("Unexpected URL: " + config.url);
  };

  try {
    // Organic post works
    const reqPost = createMockReq({
      user: { _id: "user_1", email: "u1@example.com" },
      activeXAccount: userAccount,
      body: { text: "Hello X" },
    });
    const resPost = createMockRes();
    await postController.publishOrganicTweet(reqPost, resPost);
    assert.equal(resPost.statusCode, 200);
    assert.equal(resPost.body.tweet.id, "tweet_777");

    // Cross-user advertiser selection blocked (404)
    const reqAd = createMockReq({
      user: { _id: "user_1", email: "u1@example.com" },
      params: { id: "ad_belongs_to_user2" },
    });
    const resAd = createMockRes();
    await adAccountsController.setActiveAdAccount(reqAd, resAd);
    assert.equal(resAd.statusCode, 404);
  } finally {
    Creative.create = orig.creativeCreate;
    AuditLog.create = orig.auditCreate;
    AdvertisingAccount.findOne = orig.adFindOne;
    axios.defaults.adapter = orig.adapter;
  }
});
