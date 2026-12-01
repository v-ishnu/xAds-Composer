const axios = require("axios");
const {
  getOAuth1Header,
  normalizeOAuth1Params,
} = require("./oauth1Helper");
const { refreshAccessToken } = require("./xApiV2");

const ADS_API_BASE = "https://ads-api.x.com/12";
const ADS_MCP_URL = "https://ads-api.x.com/mcp";

const READ_WRITE_ADS_ROLES = new Set([
  "ACCOUNT_ADMIN",
  "AD_MANAGER",
  "TWEET_COMPOSER",
]);

/**
 * Ensures a connected account has an active, valid OAuth 2.0 access token.
 * Refreshes automatically when expired and persists updated tokens.
 */
async function getValidTokenForAccount(connectedAccount, forceRefresh = false) {
  let accessToken = connectedAccount.getDecryptedAccessToken();
  const refreshToken = connectedAccount.getDecryptedRefreshToken();

  const shouldRefresh =
    forceRefresh ||
    (connectedAccount.tokenExpiresAt &&
      connectedAccount.tokenExpiresAt <= new Date(Date.now() + 60000));

  if (shouldRefresh && refreshToken) {
    try {
      const refreshed = await refreshAccessToken(refreshToken);
      connectedAccount.setTokens({
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresInSeconds: refreshed.expiresIn,
        scopes: refreshed.scope,
      });
      await connectedAccount.save();
      accessToken = refreshed.accessToken;
    } catch (err) {
      console.warn(
        `[X Ads API] Token refresh failed for @${connectedAccount.username}:`,
        err.message
      );
      connectedAccount.connectionStatus = "expired";
      await connectedAccount.save();
      const refreshErr = new Error(
        `X OAuth 2.0 token expired and refresh failed for @${connectedAccount.username}. Please reconnect your account.`
      );
      refreshErr.errorCode = "TOKEN_EXPIRED_OR_REVOKED";
      refreshErr.httpStatus = 401;
      refreshErr.actionableGuidance =
        "Your OAuth 2.0 session has expired or been revoked. Reconnect your X account to continue.";
      throw refreshErr;
    }
  }

  return accessToken;
}

/**
 * Safely determines which X Ads API authentication transport is available
 * for the given connected X account. Never falls back to sending an OAuth 2.0
 * Bearer token to classic v12 REST endpoints (which always returns 403).
 */
function resolveAdsTransport(connectedAccount) {
  const oauth1Tokens = connectedAccount
    ? connectedAccount.getDecryptedOauth1Tokens()
    : { oauthToken: null, oauthTokenSecret: null };
  const hasOauth1Tokens = Boolean(
    oauth1Tokens.oauthToken && oauth1Tokens.oauthTokenSecret
  );
  const hasAdsConsumerKeys = Boolean(
    (process.env.X_ADS_CONSUMER_KEY || "").trim() &&
      (process.env.X_ADS_CONSUMER_SECRET || "").trim()
  );

  const scopes = Array.isArray(connectedAccount?.scopes)
    ? connectedAccount.scopes
    : [];
  const hasAdsReadScope = scopes.includes("ads.read");
  const hasAdsWriteScope = scopes.includes("ads.write");

  if (hasOauth1Tokens && hasAdsConsumerKeys) {
    return {
      mode: "oauth1_v12",
      authMethod: "OAuth 1.0a (User Context)",
      hasOauth1Tokens,
      hasAdsConsumerKeys,
      hasAdsReadScope,
      hasAdsWriteScope,
    };
  }

  if (hasAdsReadScope || hasAdsWriteScope) {
    return {
      mode: "oauth2_mcp",
      authMethod: "OAuth 2.0 Bearer (Ads MCP)",
      hasOauth1Tokens,
      hasAdsConsumerKeys,
      hasAdsReadScope,
      hasAdsWriteScope,
    };
  }

  return {
    mode: "none",
    authMethod: "None (Ads authorization missing)",
    hasOauth1Tokens,
    hasAdsConsumerKeys,
    hasAdsReadScope,
    hasAdsWriteScope,
  };
}

/**
 * Extracts structured error details from classic X Ads v12 or OAuth 2.0 / MCP errors.
 * Never exposes secrets, tokens, cookies, or authorization headers.
 */
function classifyAdsApiError(err, context = {}) {
  const {
    method = "GET",
    endpoint = `${ADS_API_BASE}/accounts`,
    authMethod = "Unknown",
    username = "unknown",
    adsAccountId = null,
    transportMode = null,
    hasAdsConsumerKeys = Boolean(
      (process.env.X_ADS_CONSUMER_KEY || "").trim() &&
        (process.env.X_ADS_CONSUMER_SECRET || "").trim()
    ),
  } = context;

  // Preserve already classified errors
  if (err && err.isClassifiedAdsError) {
    return err;
  }

  const statusCode = err.httpStatus || err.response?.status || err.status || null;
  const responseData = err.response?.data || err.mcpErrorData || null;
  const xErrors = Array.isArray(responseData?.errors) ? responseData.errors : [];
  const xFirstError = xErrors[0] || null;
  const xErrorCode = xFirstError?.code || responseData?.type || null;
  const rawMessage =
    xFirstError?.message ||
    responseData?.detail ||
    responseData?.title ||
    (typeof responseData === "string" && responseData.trim()) ||
    err.message ||
    "Unknown X Ads API error";

  const lowerMsg = String(rawMessage).toLowerCase();
  const lowerType = String(responseData?.type || "").toLowerCase();

  let errorCode = err.errorCode || "UNKNOWN_ADS_AUTH_ERROR";
  let title = "X Ads API Error";
  let actionableGuidance = rawMessage;
  let httpStatus = statusCode || 502;

  if (errorCode === "MISSING_ADS_AUTH") {
    httpStatus = 403;
    title = "X Ads Authorization Required for @" + username;
    actionableGuidance = hasAdsConsumerKeys
      ? `@${username} is currently authorized only with organic X OAuth 2.0 scopes. Classic X Ads API v12 requires OAuth 1.0a User Context (or OAuth 2.0 ads.read/ads.write scopes for MCP). Click "Authorize Ads (OAuth 1.0a)" on your account to grant Ads access.`
      : `@${username} only has organic X OAuth 2.0 scopes and no Ads credentials. Configure X_ADS_CONSUMER_KEY & X_ADS_CONSUMER_SECRET for OAuth 1.0a Ads access, or enable OAuth 2.0 ads.read/ads.write scopes in Developer Console.`;
  } else if (errorCode === "INSUFFICIENT_ADS_WRITE_SCOPE") {
    httpStatus = 403;
    title = "Read-Only Ads Access (Missing ads.write Scope)";
    actionableGuidance =
      "Your connected X account has read-only Ads permission (ads.read) and lacks the ads.write scope required to create or modify campaigns. Re-authorize Ads access with write permissions.";
  } else if (errorCode === "ACCOUNT_SUSPENDED_OR_RESTRICTED") {
    httpStatus = 403;
    title = "Advertiser Account Suspended or Unapproved";
    actionableGuidance = rawMessage;
  } else if (statusCode === 401 || xErrorCode === 89) {
    httpStatus = 401;
    if (lowerMsg.includes("could not authenticate") || xErrorCode === 32) {
      errorCode = "INVALID_OAUTH_SIGNATURE";
      title = "Invalid OAuth 1.0a Signature or Consumer Credentials (401)";
      actionableGuidance =
        "X rejected the OAuth 1.0a signature. Verify that X_ADS_CONSUMER_KEY and X_ADS_CONSUMER_SECRET belong to the same approved Developer App and re-authorize OAuth 1.0a Ads tokens.";
    } else {
      errorCode = "TOKEN_EXPIRED_OR_REVOKED";
      title = "X Ads Token Expired or Revoked (401)";
      actionableGuidance =
        "The stored X authentication token is expired or revoked. Reconnect or re-authorize your X account.";
    }
  } else if (statusCode === 404 || lowerMsg.includes("not found") || xErrorCode === "NOT_FOUND") {
    httpStatus = 404;
    errorCode = "INVALID_ADVERTISER_ACCOUNT_ID";
    title = "Invalid or Unknown Advertiser Account ID (404)";
    actionableGuidance = adsAccountId
      ? `Advertiser account "${adsAccountId}" was not found on X Ads. Refresh your advertising accounts list and select a valid ID.`
      : "The requested X Ads resource was not found.";
  } else if (statusCode === 403) {
    if (
      lowerType.includes("missing-scopes") ||
      lowerMsg.includes("missing required oauth2 scopes") ||
      lowerMsg.includes("insufficient_scope")
    ) {
      errorCode = "MISSING_ADS_SCOPES";
      title = "Missing Required X Ads OAuth 2.0 Scopes (403)";
      actionableGuidance = `${rawMessage}. Authorize OAuth 2.0 Ads scopes (ads.read, ads.write) or use OAuth 1.0a User Context for classic /12 endpoints.`;
    } else if (
      transportMode === "oauth2_bearer_on_v12" ||
      (endpoint.includes("/12/") &&
        authMethod.includes("Bearer") &&
        !String(responseData || "").trim())
    ) {
      errorCode = "INCORRECT_AUTH_METHOD";
      title = "Incorrect Authentication Method for Classic Ads REST API (403)";
      actionableGuidance =
        "Classic X Ads API (/12) rejected OAuth 2.0 Bearer authentication with an empty 403. OAuth 1.0a User Context tokens are required for /12 endpoints, or use https://ads-api.x.com/mcp with OAuth 2.0 ads.read/ads.write scopes.";
    } else if (
      lowerMsg.includes("does not have access to the ads api") ||
      lowerMsg.includes("client not enrolled") ||
      lowerMsg.includes("client-not-enrolled") ||
      lowerMsg.includes("unauthorized_client") ||
      xErrorCode === 416
    ) {
      errorCode = "APP_NOT_ENROLLED_FOR_ADS";
      title = "Developer App Not Enrolled / Missing Ads Project Access (403)";
      actionableGuidance =
        "X reported that this Developer App is not enrolled for the requested Ads API access or Project. Verify Ads Project access and app selection in developer.x.com.";
    } else if (
      lowerMsg.includes("suspended") ||
      lowerMsg.includes("restricted") ||
      lowerMsg.includes("deleted") ||
      lowerMsg.includes("disapproved")
    ) {
      errorCode = "ACCOUNT_SUSPENDED_OR_RESTRICTED";
      title = "Advertiser Account Suspended or Restricted (403)";
      actionableGuidance = `Advertiser account access was blocked due to account status (${rawMessage}). Check billing/policy status at ads.x.com.`;
    } else if (
      lowerMsg.includes("signature") ||
      xErrorCode === 32 ||
      xErrorCode === 215
    ) {
      errorCode = "INVALID_OAUTH_SIGNATURE";
      title = "Invalid OAuth 1.0a Signature (403)";
      actionableGuidance =
        "OAuth 1.0a signature validation failed. Confirm X_ADS_CONSUMER_KEY and X_ADS_CONSUMER_SECRET match the authorizing app.";
    } else if (
      lowerMsg.includes("permission") ||
      lowerMsg.includes("unauthorized_access") ||
      lowerMsg.includes("account_admin") ||
      lowerMsg.includes("ad_manager") ||
      lowerMsg.includes("forbidden") ||
      adsAccountId
    ) {
      errorCode = "INSUFFICIENT_ADVERTISER_PERMISSIONS";
      title = "Advertiser Account Inaccessible or Insufficient Role (403)";
      actionableGuidance = `@${username} does not have sufficient advertiser role (ACCOUNT_ADMIN or AD_MANAGER) on ${adsAccountId ? `account ${adsAccountId}` : "the requested advertiser account"}, or Ads Project access is not enabled for this app on X.`;
    } else {
      errorCode = "UNKNOWN_ADS_AUTH_ERROR";
      title = "X Ads Authorization Error (403)";
      actionableGuidance = `X Ads API (${method} ${endpoint} via ${authMethod}) returned 403: ${rawMessage}`;
    }
  }

  const enriched = new Error(title);
  enriched.isClassifiedAdsError = true;
  enriched.errorCode = errorCode;
  enriched.httpStatus = httpStatus;
  enriched.actionableGuidance = actionableGuidance;
  enriched.xErrorCode = xErrorCode;
  enriched.xRawMessage = rawMessage;
  enriched.diagnostics = {
    method,
    endpoint,
    authMethod,
    responseStatus: statusCode,
    xErrorCode,
    username,
    adsAccountId,
  };
  return enriched;
}

/**
 * Executes a signed OAuth 1.0a request against classic X Ads REST API v12.
 * Never uses OAuth 2.0 Bearer tokens on /12 endpoints.
 */
async function adsV12Request(
  connectedAccount,
  method,
  path,
  { params = {}, formData = null, adsAccountId = null } = {}
) {
  const oauth1Tokens = connectedAccount.getDecryptedOauth1Tokens();
  const url = `${ADS_API_BASE}${path}`;
  const cleanParams = normalizeOAuth1Params(params);
  const cleanBody = formData ? normalizeOAuth1Params(formData) : {};
  const signParams = { ...cleanParams, ...cleanBody };

  const oauthHeader = getOAuth1Header(
    url,
    method,
    oauth1Tokens.oauthToken,
    oauth1Tokens.oauthTokenSecret,
    signParams
  );

  if (!oauthHeader) {
    throw classifyAdsApiError(new Error("Missing OAuth 1.0a Consumer Key/Secret or token"), {
      method,
      endpoint: url,
      authMethod: "OAuth 1.0a (User Context)",
      username: connectedAccount.username,
      adsAccountId,
      transportMode: "oauth1_v12",
    });
  }

  const queryString = new URLSearchParams(cleanParams).toString();
  const fullUrl = queryString ? `${url}?${queryString}` : url;

  const axiosConfig = {
    method: method.toUpperCase(),
    url: fullUrl,
    headers: {
      ...oauthHeader,
      Accept: "application/json",
    },
    timeout: 15000,
  };

  if (formData && ["POST", "PUT", "PATCH"].includes(method.toUpperCase())) {
    axiosConfig.headers["Content-Type"] = "application/x-www-form-urlencoded";
    axiosConfig.data = new URLSearchParams(cleanBody).toString();
  }

  console.log(
    "[X Ads API Trace]",
    JSON.stringify({
      method: method.toUpperCase(),
      endpoint: url,
      apiVersion: "12",
      authMethod: "OAuth 1.0a (User Context)",
      headerType: "OAuth",
      username: connectedAccount.username,
      adsAccountId: adsAccountId || null,
    })
  );

  try {
    const response = await axios(axiosConfig);
    return response.data;
  } catch (err) {
    console.warn(
      "[X Ads API Trace Error]",
      JSON.stringify({
        method: method.toUpperCase(),
        endpoint: url,
        authMethod: "OAuth 1.0a (User Context)",
        status: err.response?.status || null,
        xErrorCode: err.response?.data?.errors?.[0]?.code || null,
        username: connectedAccount.username,
        adsAccountId: adsAccountId || null,
      })
    );
    throw classifyAdsApiError(err, {
      method: method.toUpperCase(),
      endpoint: url,
      authMethod: "OAuth 1.0a (User Context)",
      username: connectedAccount.username,
      adsAccountId,
      transportMode: "oauth1_v12",
    });
  }
}

/**
 * Parses SSE (`event: message\ndata: ...`) or JSON responses from X Ads MCP.
 */
function parseMcpResponseData(rawData) {
  if (!rawData) return null;
  if (typeof rawData === "object") return rawData;

  const text = String(rawData);
  const dataLines = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6).trim())
    .filter(Boolean);

  if (dataLines.length > 0) {
    return JSON.parse(dataLines[dataLines.length - 1]);
  }
  return JSON.parse(text);
}

/**
 * Executes a tool call against https://ads-api.x.com/mcp using OAuth 2.0 Bearer (ads.read / ads.write).
 */
async function callAdsMcpTool(
  connectedAccount,
  toolName,
  args = {},
  { requireWrite = false, adsAccountId = null } = {}
) {
  const scopes = Array.isArray(connectedAccount.scopes) ? connectedAccount.scopes : [];
  if (!requireWrite && !scopes.includes("ads.read") && !scopes.includes("ads.write")) {
    const scopeErr = new Error("Missing required OAuth2 scopes: ads.read");
    scopeErr.status = 403;
    scopeErr.mcpErrorData = {
      type: "https://api.x.com/2/problems/missing-scopes",
      title: "Forbidden",
      status: 403,
      detail: "Missing required OAuth2 scopes: ads.read",
    };
    throw classifyAdsApiError(scopeErr, {
      method: "POST",
      endpoint: `${ADS_MCP_URL}#${toolName}`,
      authMethod: "OAuth 2.0 Bearer (Ads MCP)",
      username: connectedAccount.username,
      adsAccountId,
      transportMode: "oauth2_mcp",
    });
  }

  if (requireWrite && !scopes.includes("ads.write")) {
    const writeErr = new Error("Missing required OAuth2 scope: ads.write");
    writeErr.errorCode = "INSUFFICIENT_ADS_WRITE_SCOPE";
    writeErr.httpStatus = 403;
    throw classifyAdsApiError(writeErr, {
      method: "POST",
      endpoint: `${ADS_MCP_URL}#${toolName}`,
      authMethod: "OAuth 2.0 Bearer (Ads MCP)",
      username: connectedAccount.username,
      adsAccountId,
      transportMode: "oauth2_mcp",
    });
  }

  let token = await getValidTokenForAccount(connectedAccount);

  const runRpc = async (bearerToken) =>
    axios.post(
      ADS_MCP_URL,
      {
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: toolName, arguments: args },
      },
      {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        timeout: 15000,
      }
    );

  console.log(
    "[X Ads API Trace]",
    JSON.stringify({
      method: "POST",
      endpoint: `${ADS_MCP_URL}#${toolName}`,
      apiVersion: "mcp",
      authMethod: "OAuth 2.0 Bearer (Ads MCP)",
      headerType: "Bearer",
      username: connectedAccount.username,
      adsAccountId: adsAccountId || null,
    })
  );

  try {
    let response;
    try {
      response = await runRpc(token);
    } catch (firstErr) {
      if (firstErr.response?.status === 401 && connectedAccount.getDecryptedRefreshToken()) {
        token = await getValidTokenForAccount(connectedAccount, true);
        response = await runRpc(token);
      } else {
        throw firstErr;
      }
    }

    const rpc = parseMcpResponseData(response.data);
    if (rpc?.error) {
      const rpcErr = new Error(rpc.error.message || "MCP RPC error");
      rpcErr.status = rpc.error.code === -32001 ? 401 : 403;
      throw rpcErr;
    }

    const result = rpc?.result || {};
    const firstText = result?.content?.[0]?.text || "";
    let parsedText = null;
    if (firstText) {
      try {
        parsedText = JSON.parse(firstText);
      } catch (_) {
        parsedText = null;
      }
    }

    if (result.isError) {
      const toolErr = new Error(parsedText?.detail || parsedText?.title || firstText || "X Ads MCP tool error");
      toolErr.status = parsedText?.status || 403;
      toolErr.mcpErrorData = parsedText;
      throw toolErr;
    }

    return result.structuredContent || parsedText || {};
  } catch (err) {
    throw classifyAdsApiError(err, {
      method: "POST",
      endpoint: `${ADS_MCP_URL}#${toolName}`,
      authMethod: "OAuth 2.0 Bearer (Ads MCP)",
      username: connectedAccount.username,
      adsAccountId,
      transportMode: "oauth2_mcp",
    });
  }
}

/**
 * Requires an active Ads-capable transport before invoking X Ads APIs.
 */
function requireAdsTransport(connectedAccount, endpointPath = "/accounts", adsAccountId = null) {
  const transport = resolveAdsTransport(connectedAccount);
  if (transport.mode === "none") {
    const missingErr = new Error("Ads authorization missing");
    missingErr.errorCode = "MISSING_ADS_AUTH";
    missingErr.httpStatus = 403;
    throw classifyAdsApiError(missingErr, {
      method: "GET",
      endpoint: `${ADS_API_BASE}${endpointPath}`,
      authMethod: transport.authMethod,
      username: connectedAccount?.username || "unknown",
      adsAccountId,
      transportMode: "none",
      hasAdsConsumerKeys: transport.hasAdsConsumerKeys,
    });
  }
  return transport;
}

/**
 * Checks Ads API integration prerequisites and live diagnostic status.
 */
async function checkIntegrationStatus(connectedAccount) {
  const transport = resolveAdsTransport(connectedAccount);

  const status = {
    hasAppCredentials: Boolean(process.env.X_CLIENT_ID),
    clientType: process.env.X_CLIENT_SECRET ? "confidential" : "public",
    hasAdsConsumerKeys: transport.hasAdsConsumerKeys,
    hasOauth1Tokens: transport.hasOauth1Tokens,
    adsAuthMode: transport.mode,
    authMethod: transport.authMethod,
    accountConnected: Boolean(connectedAccount),
    grantedScopes: connectedAccount ? connectedAccount.scopes : [],
    hasAdsScopes: transport.hasAdsReadScope || transport.hasAdsWriteScope,
    hasAdsReadScope: transport.hasAdsReadScope,
    hasAdsWriteScope: transport.hasAdsWriteScope,
    apiAccessApproved: false,
    advertiserAccountsCount: 0,
    errorCode: null,
    error: null,
    actionableGuidance: null,
  };

  if (!status.hasAppCredentials) {
    status.errorCode = "MISSING_APP_CREDENTIALS";
    status.error = "Missing X App Credentials";
    status.actionableGuidance =
      "Set X_CLIENT_ID and X_CLIENT_SECRET in environment variables or Admin Settings.";
    return status;
  }

  if (!connectedAccount) {
    status.errorCode = "NO_CONNECTED_X_ACCOUNT";
    status.error = "No connected X Account";
    status.actionableGuidance = "Connect an active X account via OAuth 2.0.";
    return status;
  }

  try {
    const accounts = await getAdvertisingAccounts(connectedAccount);
    status.apiAccessApproved = true;
    status.advertiserAccountsCount = accounts.length;
    return status;
  } catch (err) {
    const classified = classifyAdsApiError(err, {
      username: connectedAccount.username,
      transportMode: transport.mode,
      hasAdsConsumerKeys: transport.hasAdsConsumerKeys,
    });
    status.errorCode = classified.errorCode;
    status.error = classified.message;
    status.actionableGuidance = classified.actionableGuidance;
    return status;
  }
}

/**
 * Retrieves advertising accounts associated with the authenticated X account.
 * Supports Classic REST v12 (OAuth 1.0a) or X Ads MCP (OAuth 2.0 ads.read).
 */
async function getAdvertisingAccounts(connectedAccount) {
  const transport = requireAdsTransport(connectedAccount, "/accounts");

  let rawAccounts = [];
  if (transport.mode === "oauth1_v12") {
    const payload = await adsV12Request(connectedAccount, "GET", "/accounts", {
      params: { with_deleted: false },
    });
    rawAccounts = payload?.data || [];
  } else {
    const payload = await callAdsMcpTool(connectedAccount, "list_ads_accounts", {
      with_deleted: false,
    });
    rawAccounts = payload?.data || [];
  }

  return rawAccounts
    .filter((acc) => !acc.deleted)
    .map((acc) => ({
      xAdsAccountId: acc.id,
      accountName: acc.name || `Ads Account ${acc.id}`,
      currency: acc.currency || "USD",
      timezone: acc.timezone || "UTC",
      approvalStatus: acc.approval_status || "ACCEPTED",
      industryType: acc.industry_type || "",
      spendingLimitMicro: acc.spending_limit_absolute || null,
    }));
}

/**
 * Verifies authenticated X user role/permissions on a specific advertiser account.
 */
async function assertAdsWriteAccess(connectedAccount, adAccount) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/accounts/${adAccount.xAdsAccountId}/authenticated_user_access`,
    adAccount.xAdsAccountId
  );

  if (adAccount.approvalStatus && adAccount.approvalStatus !== "ACCEPTED") {
    const statusErr = new Error(
      `Advertiser account "${adAccount.accountName}" status is ${adAccount.approvalStatus} and cannot publish or modify campaigns.`
    );
    statusErr.errorCode = "ACCOUNT_SUSPENDED_OR_RESTRICTED";
    statusErr.httpStatus = 403;
    throw classifyAdsApiError(statusErr, {
      username: connectedAccount.username,
      adsAccountId: adAccount.xAdsAccountId,
    });
  }

  if (transport.mode === "oauth2_mcp") {
    if (!transport.hasAdsWriteScope) {
      const writeErr = new Error("Read-only Ads token missing ads.write scope");
      writeErr.errorCode = "INSUFFICIENT_ADS_WRITE_SCOPE";
      writeErr.httpStatus = 403;
      throw classifyAdsApiError(writeErr, {
        username: connectedAccount.username,
        adsAccountId: adAccount.xAdsAccountId,
        transportMode: "oauth2_mcp",
      });
    }
    return { allowed: true, role: "OAUTH2_ADS_WRITE" };
  }

  // OAuth 1.0a v12 role check
  const accessPayload = await adsV12Request(
    connectedAccount,
    "GET",
    `/accounts/${adAccount.xAdsAccountId}/authenticated_user_access`,
    { adsAccountId: adAccount.xAdsAccountId }
  );
  const perms = accessPayload?.data?.permissions || [];
  const hasWriteRole = perms.some((role) => READ_WRITE_ADS_ROLES.has(role));

  if (perms.length > 0 && !hasWriteRole) {
    const roleErr = new Error(
      `@${connectedAccount.username} has read-only roles (${perms.join(", ")}) on ${adAccount.accountName}. ACCOUNT_ADMIN or AD_MANAGER is required.`
    );
    roleErr.errorCode = "INSUFFICIENT_ADVERTISER_PERMISSIONS";
    roleErr.httpStatus = 403;
    throw classifyAdsApiError(roleErr, {
      username: connectedAccount.username,
      adsAccountId: adAccount.xAdsAccountId,
      transportMode: "oauth1_v12",
    });
  }

  return { allowed: true, permissions: perms };
}

/**
 * Retrieves campaigns for an advertising account.
 */
async function listCampaigns(connectedAccount, adsAccountId, params = {}) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/accounts/${adsAccountId}/campaigns`,
    adsAccountId
  );

  if (transport.mode === "oauth1_v12") {
    const payload = await adsV12Request(
      connectedAccount,
      "GET",
      `/accounts/${adsAccountId}/campaigns`,
      {
        params: { count: 100, with_deleted: false, ...params },
        adsAccountId,
      }
    );
    return payload?.data || [];
  }

  const payload = await callAdsMcpTool(
    connectedAccount,
    "list_campaigns",
    { account_id: adsAccountId, count: 100, with_deleted: false, ...params },
    { adsAccountId }
  );
  return payload?.data || [];
}

/**
 * Creates an ad campaign in the official X Ads API.
 */
async function createCampaign(connectedAccount, adsAccountId, campaignData) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/accounts/${adsAccountId}/campaigns`,
    adsAccountId
  );

  const formPayload = {
    name: campaignData.name,
    funding_instrument_id: campaignData.fundingInstrumentId,
    daily_budget_amount_local_micro: campaignData.dailyBudgetAmountLocalMicro,
    total_budget_amount_local_micro: campaignData.totalBudgetAmountLocalMicro,
    start_time: new Date(campaignData.startTime).toISOString(),
    end_time: campaignData.endTime
      ? new Date(campaignData.endTime).toISOString()
      : undefined,
    entity_status: campaignData.status === "ACTIVE" ? "ACTIVE" : "PAUSED",
  };

  if (transport.mode === "oauth1_v12") {
    const result = await adsV12Request(
      connectedAccount,
      "POST",
      `/accounts/${adsAccountId}/campaigns`,
      { formData: formPayload, adsAccountId }
    );
    return result?.data;
  }

  const mcpRes = await callAdsMcpTool(
    connectedAccount,
    "create_campaign",
    { account_id: adsAccountId, ...formPayload },
    { requireWrite: true, adsAccountId }
  );
  return mcpRes?.data || mcpRes;
}

/**
 * Updates campaign status, budget, or dates.
 */
async function updateCampaign(
  connectedAccount,
  adsAccountId,
  externalCampaignId,
  updates
) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/accounts/${adsAccountId}/campaigns/${externalCampaignId}`,
    adsAccountId
  );

  const payload = {};
  if (updates.name) payload.name = updates.name;
  if (updates.status) {
    payload.entity_status = updates.status === "ACTIVE" ? "ACTIVE" : "PAUSED";
  }
  if (updates.dailyBudgetAmountLocalMicro) {
    payload.daily_budget_amount_local_micro =
      updates.dailyBudgetAmountLocalMicro;
  }
  if (updates.endTime) {
    payload.end_time = new Date(updates.endTime).toISOString();
  }

  if (transport.mode === "oauth1_v12") {
    const res = await adsV12Request(
      connectedAccount,
      "PUT",
      `/accounts/${adsAccountId}/campaigns/${externalCampaignId}`,
      { formData: payload, adsAccountId }
    );
    return res?.data;
  }

  const mcpRes = await callAdsMcpTool(
    connectedAccount,
    "update_campaign",
    { account_id: adsAccountId, campaign_id: externalCampaignId, ...payload },
    { requireWrite: true, adsAccountId }
  );
  return mcpRes?.data || mcpRes;
}

/**
 * Creates a Line Item (Ad Group) in the official X Ads API.
 */
async function createLineItem(connectedAccount, adsAccountId, lineItemData) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/accounts/${adsAccountId}/line_items`,
    adsAccountId
  );

  const payload = {
    campaign_id: lineItemData.externalCampaignId,
    name: lineItemData.name,
    bid_amount_local_micro: lineItemData.bidAmountLocalMicro,
    bid_strategy: lineItemData.bidStrategy || "AUTO",
    billing_event: lineItemData.billingEvent || "LINK_CLICKS",
    placements: lineItemData.placements || ["ALL_ON_TWITTER"],
    entity_status: lineItemData.status === "ACTIVE" ? "ACTIVE" : "PAUSED",
    start_time: lineItemData.startTime
      ? new Date(lineItemData.startTime).toISOString()
      : new Date().toISOString(),
  };

  if (transport.mode === "oauth1_v12") {
    const res = await adsV12Request(
      connectedAccount,
      "POST",
      `/accounts/${adsAccountId}/line_items`,
      { formData: payload, adsAccountId }
    );
    return res?.data;
  }

  const mcpRes = await callAdsMcpTool(
    connectedAccount,
    "create_line_item",
    { account_id: adsAccountId, ...payload },
    { requireWrite: true, adsAccountId }
  );
  return mcpRes?.data || mcpRes;
}

/**
 * Promotes a tweet for a line item.
 */
async function createPromotedTweet(
  connectedAccount,
  adsAccountId,
  lineItemId,
  tweetId
) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/accounts/${adsAccountId}/promoted_tweets`,
    adsAccountId
  );

  if (transport.mode === "oauth1_v12") {
    const res = await adsV12Request(
      connectedAccount,
      "POST",
      `/accounts/${adsAccountId}/promoted_tweets`,
      {
        formData: {
          line_item_id: lineItemId,
          tweet_ids: [tweetId],
        },
        adsAccountId,
      }
    );
    return res?.data;
  }

  const mcpRes = await callAdsMcpTool(
    connectedAccount,
    "promote_post",
    { account_id: adsAccountId, line_item_id: lineItemId, tweet_ids: [tweetId] },
    { requireWrite: true, adsAccountId }
  );
  return mcpRes?.data || mcpRes;
}

/**
 * Creates a Website Card on X Ads.
 */
async function createWebsiteCard(connectedAccount, adsAccountId, cardData) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/accounts/${adsAccountId}/cards/website`,
    adsAccountId
  );

  const payload = {
    name: cardData.name || "Website Card",
    website_url: cardData.websiteUrl,
    website_title: cardData.headline || "",
    image_media_id: cardData.mediaIdString || undefined,
  };

  if (transport.mode === "oauth1_v12") {
    const res = await adsV12Request(
      connectedAccount,
      "POST",
      `/accounts/${adsAccountId}/cards/website`,
      { formData: payload, adsAccountId }
    );
    return res?.data;
  }

  const mcpRes = await callAdsMcpTool(
    connectedAccount,
    "create_card",
    { account_id: adsAccountId, card_type: "WEBSITE", ...payload },
    { requireWrite: true, adsAccountId }
  );
  return mcpRes?.data || mcpRes;
}

/**
 * Retrieves campaign performance analytics from X Ads API.
 */
async function getCampaignStats(
  connectedAccount,
  adsAccountId,
  campaignIds = [],
  startTime = null,
  endTime = null
) {
  const transport = requireAdsTransport(
    connectedAccount,
    `/stats/accounts/${adsAccountId}`,
    adsAccountId
  );

  const now = new Date();
  const start = startTime || new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const end = endTime || now;

  const params = {
    entity: "CAMPAIGN",
    entity_ids: campaignIds.join(","),
    metric_groups: "ENGAGEMENT,BILLING,WEB_CONVERSION",
    start_time: start.toISOString(),
    end_time: end.toISOString(),
    granularity: "TOTAL",
  };

  if (transport.mode === "oauth1_v12") {
    const res = await adsV12Request(
      connectedAccount,
      "GET",
      `/stats/accounts/${adsAccountId}`,
      { params, adsAccountId }
    );
    return res?.data || [];
  }

  const mcpRes = await callAdsMcpTool(
    connectedAccount,
    "get_account_stats",
    { account_id: adsAccountId, ...params },
    { adsAccountId }
  );
  return mcpRes?.data || [];
}

module.exports = {
  ADS_API_BASE,
  ADS_MCP_URL,
  getValidTokenForAccount,
  resolveAdsTransport,
  classifyAdsApiError,
  adsV12Request,
  callAdsMcpTool,
  parseMcpResponseData,
  checkIntegrationStatus,
  getAdvertisingAccounts,
  assertAdsWriteAccess,
  listCampaigns,
  createCampaign,
  updateCampaign,
  createLineItem,
  createPromotedTweet,
  createWebsiteCard,
  getCampaignStats,
};
