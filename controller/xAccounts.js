const ConnectedXAccount = require("../models/connectedXAccount");
const AdvertisingAccount = require("../models/advertisingAccount");
const OAuthState = require("../models/oauthState");
const User = require("../models/user");
const xApiV2 = require("../services/xApiV2");
const oauth1Helper = require("../services/oauth1Helper");
const {
  checkIntegrationStatus,
  getAdvertisingAccounts,
} = require("../services/xAdsApi");
const { logAudit } = require("../services/auditService");

/**
 * Step 1: Initiate OAuth 2.0 PKCE Connection
 * Endpoint: GET /api/x-accounts/connect
 */
async function startOAuth(req, res) {
  return initiateOAuth2Flow(req, res, {
    flowType: "oauth2",
    scopes: xApiV2.getConfiguredScopes(),
  });
}

/**
 * Separate OAuth 2.0 Ads Scopes Flow (for X Ads MCP API: ads.read / ads.write)
 * Endpoint: GET /api/x-accounts/ads/connect-oauth2
 */
async function startAdsOAuth2(req, res) {
  const baseScopes = xApiV2.getConfiguredScopes();
  const adsScopes = Array.from(
    new Set([...baseScopes, "ads.read", "ads.write", "offline.access"])
  );
  return initiateOAuth2Flow(req, res, {
    flowType: "oauth2_ads",
    scopes: adsScopes,
  });
}

async function initiateOAuth2Flow(req, res, { flowType, scopes }) {
  const initiatedAt = new Date().toISOString();

  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: "Authentication required to connect an X account.",
      });
    }

    const { verifier, challenge } = xApiV2.generatePkcePair();
    const state = xApiV2.generateState();
    const redirectUri = xApiV2.getRedirectUri();
    const applicationType = xApiV2.getClientType();

    // 1. Persist state and verifier in MongoDB with a 10-minute TTL
    await OAuthState.create({
      flowType,
      state,
      codeVerifier: verifier,
      userId: req.user._id,
      redirectUri,
      scopes,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000), // 10 minutes
      used: false,
    });

    // 2. Also record in session for server-side session state verification
    req.session.oauthState = state;
    req.session.oauthCodeVerifier = verifier;

    // Explicitly persist session before returning JSON
    await new Promise((resolve) => req.session.save(resolve));

    // 3. Construct official X authorization URL
    const authUrl = xApiV2.getAuthorizationUrl(state, challenge, redirectUri, scopes);

    // Safe diagnostic logging (never logs clientSecret, verifier, tokens, or session cookie)
    console.log(
      "[OAuth Diagnostics]",
      JSON.stringify({
        stage: "STAGE_A_INITIATE",
        flowType,
        timestamp: initiatedAt,
        userEmail: req.user.email,
        applicationType,
        clientIdPresent: Boolean(process.env.X_CLIENT_ID),
        clientSecretPresent: Boolean(process.env.X_CLIENT_SECRET),
        callbackUrl: redirectUri,
        requestedScopes: scopes,
        stateValidation: "session+mongodb",
        pkceChallengeMethod: "S256",
        authorizationEndpoint: xApiV2.X_AUTH_BASE,
      })
    );

    await logAudit({
      userId: req.user._id,
      userEmail: req.user.email,
      action: flowType === "oauth2_ads" ? "OAUTH2_ADS_INITIATED" : "OAUTH_INITIATED",
      category: "X_ACCOUNT",
      details: {
        timestamp: initiatedAt,
        flowType,
        applicationType,
        redirectUri,
        scopes,
        pkceChallengeMethod: "S256",
      },
      req,
    });

    return res.json({
      success: true,
      authUrl,
    });
  } catch (err) {
    console.error("[OAuth Diagnostics]", JSON.stringify({
      stage: "STAGE_A_INITIATE_ERROR",
      timestamp: initiatedAt,
      error: err.message,
    }));
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to initialize X OAuth authorization",
    });
  }
}

/**
 * Step 1 (Ads API v12): Initiate 3-Legged OAuth 1.0a User Context Flow
 * Endpoint: GET /api/x-accounts/ads/connect
 */
async function startAdsOAuth1(req, res) {
  const initiatedAt = new Date().toISOString();

  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: "Authentication required to authorize X Ads access.",
      });
    }

    const { accountId } = req.query;
    let targetConnectedAccount = null;
    if (accountId) {
      targetConnectedAccount = await ConnectedXAccount.findOne({
        _id: accountId,
        userId: req.user._id,
      });
      if (!targetConnectedAccount) {
        return res.status(404).json({
          success: false,
          error: "Connected X account not found for Ads authorization.",
        });
      }
    }

    const callbackUrl = xApiV2.getRedirectUri();
    const requestTokenResult = await oauth1Helper.requestOAuth1RequestToken(
      callbackUrl
    );
    const authUrl = oauth1Helper.getOAuth1AuthorizeUrl(
      requestTokenResult.oauthToken
    );

    await OAuthState.create({
      flowType: "oauth1",
      state: requestTokenResult.oauthToken,
      oauthTokenSecret: requestTokenResult.oauthTokenSecret,
      targetConnectedAccountId: targetConnectedAccount
        ? targetConnectedAccount._id
        : null,
      userId: req.user._id,
      redirectUri: callbackUrl,
      scopes: ["oauth1.ads"],
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      used: false,
    });

    req.session.oauth1Token = requestTokenResult.oauthToken;
    req.session.oauth1TokenSecret = requestTokenResult.oauthTokenSecret;
    req.session.oauth1TargetAccountId = targetConnectedAccount
      ? String(targetConnectedAccount._id)
      : null;

    await new Promise((resolve) => req.session.save(resolve));

    console.log(
      "[OAuth1 Diagnostics]",
      JSON.stringify({
        stage: "OAUTH1_INITIATE",
        timestamp: initiatedAt,
        userEmail: req.user.email,
        callbackUrl,
        targetAccountUsername: targetConnectedAccount?.username || null,
      })
    );

    await logAudit({
      userId: req.user._id,
      userEmail: req.user.email,
      action: "OAUTH1_ADS_INITIATED",
      category: "X_ACCOUNT",
      details: {
        timestamp: initiatedAt,
        targetConnectedAccountId: targetConnectedAccount?._id || null,
      },
      req,
    });

    return res.json({
      success: true,
      authUrl,
    });
  } catch (err) {
    console.error("[OAuth1 Diagnostics] startAdsOAuth1 error:", err.message);
    const status = err.status || 500;
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      success: false,
      code: err.errorCode || "OAUTH1_INITIATE_FAILED",
      error: err.message || "Failed to initialize OAuth 1.0a Ads authorization",
    });
  }
}

/**
 * Handles 3-legged OAuth 1.0a callback on the shared callback URL.
 */
async function handleOAuth1Callback(req, res) {
  const { oauth_token: oauthToken, oauth_verifier: oauthVerifier, denied } = req.query;

  const clearSessionOAuth1 = () => {
    if (req.session) {
      req.session.oauth1Token = null;
      req.session.oauth1TokenSecret = null;
      req.session.oauth1TargetAccountId = null;
    }
  };

  if (denied) {
    clearSessionOAuth1();
    return res.redirect(
      `/dashboard?error=${encodeURIComponent("X Ads authorization was cancelled by user.")}#accounts`
    );
  }

  if (!oauthToken || !oauthVerifier) {
    clearSessionOAuth1();
    return res.redirect(
      `/dashboard?error=${encodeURIComponent("Missing OAuth 1.0a token or verifier from X callback.")}#accounts`
    );
  }

  const sessionToken = req.session?.oauth1Token || null;
  if (!sessionToken || sessionToken !== oauthToken) {
    clearSessionOAuth1();
    return res.redirect(
      `/dashboard?error=${encodeURIComponent("OAuth 1.0a session state mismatch. Ensure authorization begins and finishes on the same domain.")}#accounts`
    );
  }

  try {
    const stateRecord = await OAuthState.findOne({
      state: oauthToken,
      flowType: "oauth1",
    });

    if (!stateRecord || stateRecord.used || stateRecord.expiresAt < new Date()) {
      clearSessionOAuth1();
      return res.redirect(
        `/dashboard?error=${encodeURIComponent("OAuth 1.0a authorization session expired or was already used.")}#accounts`
      );
    }

    const consumed = await OAuthState.findOneAndUpdate(
      { _id: stateRecord._id, used: false },
      { $set: { used: true } },
      { new: true }
    );
    if (!consumed) {
      clearSessionOAuth1();
      return res.redirect(
        `/dashboard?error=${encodeURIComponent("OAuth 1.0a authorization token was already consumed.")}#accounts`
      );
    }

    const tokenSecret = req.session.oauth1TokenSecret || consumed.oauthTokenSecret;
    const targetAccountId =
      req.session.oauth1TargetAccountId ||
      (consumed.targetConnectedAccountId ? String(consumed.targetConnectedAccountId) : null);
    clearSessionOAuth1();

    let authenticatedUser = req.user;
    if (!authenticatedUser && consumed.userId) {
      authenticatedUser = await User.findById(consumed.userId);
      if (authenticatedUser && authenticatedUser.status === "active") {
        req.user = authenticatedUser;
        req.session.userId = authenticatedUser._id;
        req.session.role = authenticatedUser.role;
      }
    }

    if (!authenticatedUser || authenticatedUser.status !== "active") {
      return res.redirect(
        `/login?error=${encodeURIComponent("Session expired during OAuth 1.0a Ads authorization.")}`
      );
    }

    const accessResult = await oauth1Helper.exchangeOAuth1AccessToken(
      oauthToken,
      tokenSecret,
      oauthVerifier
    );

    const xUserId = accessResult.userId;
    const screenName = accessResult.screenName;

    let account = null;
    if (targetAccountId) {
      const targetAccount = await ConnectedXAccount.findOne({
        _id: targetAccountId,
        userId: authenticatedUser._id,
      });
      if (
        targetAccount &&
        xUserId &&
        String(targetAccount.xUserId) !== String(xUserId)
      ) {
        return res.redirect(
          `/dashboard?error=${encodeURIComponent(`OAuth 1.0a authorization returned @${screenName}, which does not match @${targetAccount.username}. Log into @${targetAccount.username} on x.com before authorizing Ads.`)}#accounts`
        );
      }
      account = targetAccount;
    }

    if (!account && xUserId) {
      account = await ConnectedXAccount.findOne({
        userId: authenticatedUser._id,
        xUserId: String(xUserId),
      });
    }

    if (!account) {
      account = new ConnectedXAccount({
        userId: authenticatedUser._id,
        xUserId: String(xUserId || screenName),
        username: screenName,
        displayName: screenName,
      });
    }

    account.setOauth1Tokens({
      oauthToken: accessResult.oauthToken,
      oauthTokenSecret: accessResult.oauthTokenSecret,
    });
    await account.save();

    if (!authenticatedUser.activeConnectedXAccountId) {
      authenticatedUser.activeConnectedXAccountId = account._id;
      await authenticatedUser.save();
    }

    // Sync advertising accounts using the newly authorized OAuth 1.0a User Context
    let adSyncWarning = null;
    try {
      const adAccounts = await getAdvertisingAccounts(account);
      for (const adAcc of adAccounts) {
        await AdvertisingAccount.findOneAndUpdate(
          { userId: authenticatedUser._id, xAdsAccountId: adAcc.xAdsAccountId },
          {
            ...adAcc,
            connectedXAccountId: account._id,
            userId: authenticatedUser._id,
            lastSyncedAt: new Date(),
          },
          { upsert: true }
        );
      }
    } catch (adErr) {
      adSyncWarning = adErr.actionableGuidance || adErr.message;
    }

    await logAudit({
      userId: authenticatedUser._id,
      userEmail: authenticatedUser.email,
      action: "AUTHORIZED_X_ADS_OAUTH1",
      category: "X_ACCOUNT",
      details: {
        accountId: account._id,
        username: account.username,
        adSyncWarning,
      },
      req,
    });

    await new Promise((resolve) => req.session.save(resolve));

    if (adSyncWarning) {
      return res.redirect(
        `/dashboard?connected=${encodeURIComponent(account.username)}&error=${encodeURIComponent(adSyncWarning)}#accounts`
      );
    }

    return res.redirect(
      `/dashboard?connected=${encodeURIComponent(account.username)}#accounts`
    );
  } catch (err) {
    console.error("[OAuth1 Diagnostics] handleOAuth1Callback error:", err.message);
    return res.redirect(
      `/dashboard?error=${encodeURIComponent(err.message || "Failed to complete OAuth 1.0a Ads authorization.")}#accounts`
    );
  }
}

/**
 * Step 3 & 4 & 5: Handle OAuth Callback, Exchange Code, Verify Identity & Save
 * Endpoint: GET /api/x-accounts/callback
 */
async function oauthCallback(req, res) {
  // Dispatch 3-legged OAuth 1.0a Ads callback if oauth_token or denied is present
  if (req.query.oauth_token || req.query.denied) {
    return handleOAuth1Callback(req, res);
  }

  const callbackReceivedAt = new Date().toISOString();
  const { code, state, error, error_description } = req.query;
  const sessionState = req.session?.oauthState || null;

  console.log(
    "[OAuth Diagnostics]",
    JSON.stringify({
      stage: "STAGE_D_CALLBACK_RECEIVED",
      timestamp: callbackReceivedAt,
      hasCode: Boolean(code),
      hasState: Boolean(state),
      hasSessionState: Boolean(sessionState),
      hasError: Boolean(error),
      errorCode: error || null,
      callbackUrlConfigured: xApiV2.getRedirectUri(),
    })
  );

  const clearSessionOAuth = () => {
    if (req.session) {
      req.session.oauthState = null;
      req.session.oauthCodeVerifier = null;
    }
  };

  // 1. Handle user cancellation or OAuth error parameters from X
  if (error) {
    clearSessionOAuth();
    const isUserDenied = error === "access_denied";
    const userMessage = isUserDenied
      ? "Authorization was cancelled by user."
      : (error_description || error);

    console.warn(
      "[OAuth Diagnostics]",
      JSON.stringify({
        stage: "STAGE_C_CONSENT_DENIED_OR_ERROR",
        timestamp: new Date().toISOString(),
        error,
        errorDescription: error_description || null,
      })
    );

    return res.redirect(
      `/dashboard?error=${encodeURIComponent(userMessage)}#accounts`
    );
  }

  // 2. Validate presence of code and state
  if (!code || !state) {
    clearSessionOAuth();
    console.error("[OAuth Diagnostics] Callback received with missing code or state.");
    return res.redirect(
      `/dashboard?error=${encodeURIComponent("Missing authorization code or state parameter.")}#accounts`
    );
  }

  // 3. Validate state against server-side session (CSRF protection)
  if (!sessionState || sessionState !== state) {
    clearSessionOAuth();
    console.error(
      "[OAuth Diagnostics]",
      JSON.stringify({
        stage: "STAGE_D_SESSION_STATE_MISMATCH",
        timestamp: new Date().toISOString(),
        hasSessionState: Boolean(sessionState),
        stateMatchedSession: false,
      })
    );
    const mismatchMsg = !sessionState
      ? "OAuth session state was missing on callback. Ensure you start and complete authorization on the exact same host and browser as your callback URL."
      : "Security state verification failed (session mismatch). Please initiate a new X connection.";
    return res.redirect(
      `/dashboard?error=${encodeURIComponent(mismatchMsg)}#accounts`
    );
  }

  try {
    // 4. Find and validate state in the database
    const oauthRecord = await OAuthState.findOne({ state });

    if (!oauthRecord) {
      clearSessionOAuth();
      console.error("[OAuth Diagnostics] State record not found in database.");
      return res.redirect(
        `/dashboard?error=${encodeURIComponent("Authorization request timed out or state is invalid. Please try connecting again.")}#accounts`
      );
    }

    if (oauthRecord.used) {
      clearSessionOAuth();
      console.warn("[OAuth Diagnostics] Replay attack prevented: state was already used.");
      return res.redirect(
        `/dashboard?error=${encodeURIComponent("This authorization link has already been used. Please initiate a new connection.")}#accounts`
      );
    }

    if (oauthRecord.expiresAt < new Date()) {
      clearSessionOAuth();
      console.warn("[OAuth Diagnostics] Authorization state has expired.");
      return res.redirect(
        `/dashboard?error=${encodeURIComponent("Authorization session has expired. Please try connecting again.")}#accounts`
      );
    }

    // Atomically mark state as consumed (prevents concurrent replay races)
    const consumedRecord = await OAuthState.findOneAndUpdate(
      { _id: oauthRecord._id, used: false },
      { $set: { used: true } },
      { new: true }
    );

    if (!consumedRecord) {
      clearSessionOAuth();
      return res.redirect(
        `/dashboard?error=${encodeURIComponent("This authorization link has already been consumed. Please initiate a new connection.")}#accounts`
      );
    }

    const codeVerifier = req.session.oauthCodeVerifier || consumedRecord.codeVerifier;
    clearSessionOAuth();

    // 5. Resolve authenticated user context
    let authenticatedUser = req.user;
    if (!authenticatedUser && consumedRecord.userId) {
      authenticatedUser = await User.findById(consumedRecord.userId);
      if (authenticatedUser && authenticatedUser.status === "active") {
        req.user = authenticatedUser;
        req.session.userId = authenticatedUser._id;
        req.session.role = authenticatedUser.role;
      }
    }

    if (!authenticatedUser || authenticatedUser.status !== "active") {
      console.error("[OAuth Diagnostics] No active platform user session found for OAuth callback.");
      return res.redirect(
        `/login?error=${encodeURIComponent("Session expired during authorization. Please log in again.")}`
      );
    }

    // 6. Exchange authorization code for tokens using PKCE verifier
    console.log(
      "[OAuth Diagnostics]",
      JSON.stringify({
        stage: "STAGE_E_TOKEN_EXCHANGE_START",
        timestamp: new Date().toISOString(),
        tokenEndpoint: xApiV2.X_TOKEN_URL,
        applicationType: xApiV2.getClientType(),
        callbackUrl: consumedRecord.redirectUri,
      })
    );
    const tokens = await xApiV2.exchangeCodeForTokens(
      code,
      codeVerifier,
      consumedRecord.redirectUri
    );
    console.log(
      "[OAuth Diagnostics]",
      JSON.stringify({
        stage: "STAGE_E_TOKEN_EXCHANGE_SUCCESS",
        timestamp: new Date().toISOString(),
        scopesGranted: tokens.scope || "default",
        hasRefreshToken: Boolean(tokens.refreshToken),
      })
    );

    // 7. Verify X Identity by calling GET /2/users/me
    console.log(
      "[OAuth Diagnostics]",
      JSON.stringify({
        stage: "STAGE_F_IDENTITY_VERIFY_START",
        timestamp: new Date().toISOString(),
        endpoint: `${xApiV2.X_API_BASE}/users/me`,
      })
    );
    const xUser = await xApiV2.getAuthenticatedUser(tokens.accessToken);
    console.log(
      "[OAuth Diagnostics]",
      JSON.stringify({
        stage: "STAGE_F_IDENTITY_VERIFY_SUCCESS",
        timestamp: new Date().toISOString(),
        username: xUser.username,
      })
    );

    // 7. Store / Reconnect ConnectedXAccount in database with AES-256-GCM encrypted tokens
    let account = await ConnectedXAccount.findOne({
      userId: authenticatedUser._id,
      xUserId: xUser.id,
    });

    if (!account) {
      account = new ConnectedXAccount({
        userId: authenticatedUser._id,
        xUserId: xUser.id,
        username: xUser.username,
        displayName: xUser.name,
        profileImage: xUser.profile_image_url || "",
      });
    } else {
      // Reconnecting existing account: update profile info
      account.username = xUser.username;
      account.displayName = xUser.name;
      account.profileImage = xUser.profile_image_url || account.profileImage;
    }

    // Encrypts tokens at rest using AES-256-GCM
    account.setTokens({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresInSeconds: tokens.expiresIn,
      scopes: tokens.scope,
    });

    await account.save();

    // Set as active account if user currently has none
    if (!authenticatedUser.activeConnectedXAccountId) {
      authenticatedUser.activeConnectedXAccountId = account._id;
      await authenticatedUser.save();
    }

    // 8. Auto-sync associated advertiser accounts (non-blocking for organic connection)
    try {
      const adAccounts = await getAdvertisingAccounts(account);
      for (const adAcc of adAccounts) {
        await AdvertisingAccount.findOneAndUpdate(
          { userId: authenticatedUser._id, xAdsAccountId: adAcc.xAdsAccountId },
          {
            ...adAcc,
            connectedXAccountId: account._id,
            userId: authenticatedUser._id,
            lastSyncedAt: new Date(),
          },
          { upsert: true }
        );
      }
      console.log(`[OAuth Diagnostics] Synchronized ${adAccounts.length} advertising accounts for @${xUser.username}.`);
    } catch (adErr) {
      console.warn(
        `[OAuth Diagnostics] Ads account sync note for @${account.username}: ${adErr.message}. (Account connection is still valid for organic features).`
      );
    }

    // Record audit event
    await logAudit({
      userId: authenticatedUser._id,
      userEmail: authenticatedUser.email,
      action: "CONNECTED_X_ACCOUNT",
      category: "X_ACCOUNT",
      details: {
        xUserId: xUser.id,
        username: xUser.username,
        accountId: account._id,
      },
      req,
    });

    // Save session to ensure cookies and user state are committed
    await new Promise((resolve) => req.session.save(resolve));

    return res.redirect(
      `/dashboard?connected=${encodeURIComponent(xUser.username)}#accounts`
    );
  } catch (err) {
    console.error("[OAuth Diagnostics] oauthCallback error:", err.message);
    const clientMessage =
      err.oauthData?.error_description ||
      err.message ||
      "Failed to complete X authorization";

    return res.redirect(
      `/dashboard?error=${encodeURIComponent(clientMessage)}#accounts`
    );
  }
}

/**
 * Lists all connected X accounts for the authenticated user
 * Endpoint: GET /api/x-accounts
 */
async function listAccounts(req, res) {
  try {
    const accounts = await ConnectedXAccount.find({ userId: req.user._id })
      .sort({ createdAt: -1 });

    const accountsWithMeta = await Promise.all(
      accounts.map(async (acc) => {
        const adAccountsCount = await AdvertisingAccount.countDocuments({
          connectedXAccountId: acc._id,
        });

        const isTokenExpired =
          acc.tokenExpiresAt && acc.tokenExpiresAt < new Date();

        return {
          ...acc.toJSON(),
          associatedAdAccountsCount: adAccountsCount,
          isActive: String(req.user.activeConnectedXAccountId) === String(acc._id),
          isTokenExpired,
        };
      })
    );

    return res.json({
      success: true,
      accounts: accountsWithMeta,
      activeAccountId: req.user.activeConnectedXAccountId,
    });
  } catch (err) {
    console.error("[X Accounts Controller] listAccounts error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to list connected accounts",
    });
  }
}

/**
 * Switches the active workspace X account
 * Endpoint: POST /api/x-accounts/:id/select
 */
async function setActiveAccount(req, res) {
  const { id } = req.params;

  try {
    const account = await ConnectedXAccount.findOne({
      _id: id,
      userId: req.user._id,
    });

    if (!account) {
      return res.status(404).json({
        success: false,
        error: "Connected account not found",
      });
    }

    req.user.activeConnectedXAccountId = account._id;

    // Pick first available ad account for this connected account
    const adAccount = await AdvertisingAccount.findOne({
      connectedXAccountId: account._id,
    });
    if (adAccount) {
      req.user.activeAdvertisingAccountId = adAccount._id;
    }

    await req.user.save();

    await logAudit({
      userId: req.user._id,
      userEmail: req.user.email,
      action: "SWITCHED_ACTIVE_X_ACCOUNT",
      category: "X_ACCOUNT",
      details: { accountId: id, username: account.username },
      req,
    });

    return res.json({
      success: true,
      message: `Active account switched to @${account.username}`,
      activeAccountId: account._id,
      activeAdAccountId: req.user.activeAdvertisingAccountId,
    });
  } catch (err) {
    console.error("[X Accounts Controller] setActiveAccount error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to switch active account",
    });
  }
}

/**
 * Disconnects an X account from the workspace
 * Endpoint: DELETE /api/x-accounts/:id
 */
async function disconnectAccount(req, res) {
  const { id } = req.params;

  try {
    const account = await ConnectedXAccount.findOne({
      _id: id,
      userId: req.user._id,
    });

    if (!account) {
      return res.status(404).json({
        success: false,
        error: "Connected account not found",
      });
    }

    // Delete associated ad accounts
    await AdvertisingAccount.deleteMany({ connectedXAccountId: account._id });
    await ConnectedXAccount.findByIdAndDelete(account._id);

    // If active account was deleted, switch to another or null
    if (String(req.user.activeConnectedXAccountId) === String(account._id)) {
      const remaining = await ConnectedXAccount.findOne({
        userId: req.user._id,
      });
      req.user.activeConnectedXAccountId = remaining ? remaining._id : null;
      req.user.activeAdvertisingAccountId = null;
      await req.user.save();
    }

    await logAudit({
      userId: req.user._id,
      userEmail: req.user.email,
      action: "DISCONNECTED_X_ACCOUNT",
      category: "X_ACCOUNT",
      details: { accountId: id, username: account.username },
      req,
    });

    return res.json({
      success: true,
      message: `Disconnected @${account.username}`,
    });
  } catch (err) {
    console.error("[X Accounts Controller] disconnectAccount error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to disconnect account",
    });
  }
}

/**
 * Re-synchronizes profile and advertising accounts from X
 * Endpoint: POST /api/x-accounts/:id/sync
 */
async function syncAccount(req, res) {
  const { id } = req.params;

  try {
    const account = await ConnectedXAccount.findOne({
      _id: id,
      userId: req.user._id,
    });

    if (!account) {
      return res.status(404).json({
        success: false,
        error: "Connected account not found",
      });
    }

    const { getValidTokenForAccount } = require("../services/xAdsApi");
    const token = account.encryptedAccessToken
      ? await getValidTokenForAccount(account)
      : null;

    if (token) {
      const xUser = await xApiV2.getAuthenticatedUser(token);
      account.username = xUser.username;
      account.displayName = xUser.name;
      account.profileImage = xUser.profile_image_url || account.profileImage;
      account.lastSyncedAt = new Date();
      account.connectionStatus = "connected";
      await account.save();
    }

    // Sync advertising accounts
    let syncedAdAccounts = 0;
    let adSyncError = null;
    try {
      const adAccounts = await getAdvertisingAccounts(account);
      for (const adAcc of adAccounts) {
        await AdvertisingAccount.findOneAndUpdate(
          { userId: req.user._id, xAdsAccountId: adAcc.xAdsAccountId },
          {
            ...adAcc,
            connectedXAccountId: account._id,
            userId: req.user._id,
            lastSyncedAt: new Date(),
          },
          { upsert: true }
        );
      }
      syncedAdAccounts = adAccounts.length;
    } catch (adErr) {
      adSyncError = adErr.actionableGuidance || adErr.message;
      console.warn(
        `[X Accounts Controller] Ads API sync skipped for ${account.username}:`,
        adErr.message
      );
    }

    await logAudit({
      userId: req.user._id,
      userEmail: req.user.email,
      action: "SYNCED_X_ACCOUNT",
      category: "X_ACCOUNT",
      details: { accountId: id, syncedAdAccounts, adSyncError },
      req,
    });

    return res.json({
      success: true,
      message: `Account @${account.username} successfully synchronized`,
      account: account.toJSON(),
      syncedAdAccounts,
      adSyncError,
    });
  } catch (err) {
    console.error("[X Accounts Controller] syncAccount error:", err.message);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to synchronize X account",
    });
  }
}

/**
 * Evaluates integration readiness and developer portal diagnostic status
 * Endpoint: GET /api/x-accounts/diagnostics
 */
async function getIntegrationDiagnostics(req, res) {
  try {
    const activeAccount = req.activeXAccount;
    const diagnostics = await checkIntegrationStatus(activeAccount);
    const oauth2Config = xApiV2.getOAuthConfigDiagnostics();

    return res.json({
      success: true,
      diagnostics: {
        ...diagnostics,
        oauth2Config,
        portalChecklist: [
          "Ensure the App is attached to a Project (not a Standalone App) in developer.x.com.",
          "Under User authentication settings, enable OAuth 1.0a (for Classic X Ads REST API v12) and OAuth 2.0.",
          `Verify App type matches client auth (${oauth2Config.applicationType === "confidential" ? "Web App, Automated App or Bot (Confidential Client)" : "Native App (Public Client)"}).`,
          "Set App permissions to 'Read and write' and confirm Ads API approval is attached to this exact App ID.",
          `Register Callback URI character-for-character as: ${oauth2Config.callbackUrl}`,
          "Authorize OAuth 1.0a Ads User Context (via 'Authorize Ads (OAuth 1.0a)') or OAuth 2.0 Ads scopes (ads.read, ads.write) for your connected X handle.",
          "Confirm the connected X handle holds ACCOUNT_ADMIN or AD_MANAGER access on the target advertiser account in ads.x.com.",
        ],
      },
    });
  } catch (err) {
    console.error("[X Accounts Controller] getIntegrationDiagnostics error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to evaluate integration diagnostics",
    });
  }
}

module.exports = {
  startOAuth,
  startAdsOAuth1,
  startAdsOAuth2,
  oauthCallback,
  listAccounts,
  setActiveAccount,
  disconnectAccount,
  syncAccount,
  getIntegrationDiagnostics,
};
