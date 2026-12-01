const OAuth = require("oauth-1.0a");
const crypto = require("crypto");
const axios = require("axios");
if (typeof WebSocketPair === "undefined") {
  try {
    require("dotenv").config();
  } catch (_) {}
}

const X_OAUTH1_REQUEST_TOKEN_URL = "https://api.x.com/oauth/request_token";
const X_OAUTH1_AUTHORIZE_URL = "https://api.x.com/oauth/authorize";
const X_OAUTH1_ACCESS_TOKEN_URL = "https://api.x.com/oauth/access_token";

/**
 * Creates an OAuth 1.0a HMAC-SHA1 signer using configured Consumer Key & Secret.
 */
function getOAuth1Signer() {
  const consumerKey = (process.env.X_ADS_CONSUMER_KEY || "").trim();
  const consumerSecret = (process.env.X_ADS_CONSUMER_SECRET || "").trim();

  if (!consumerKey || !consumerSecret) {
    return null;
  }

  return OAuth({
    consumer: {
      key: consumerKey,
      secret: consumerSecret,
    },
    signature_method: "HMAC-SHA1",
    hash_function(base_string, key) {
      return crypto.createHmac("sha1", key).update(base_string).digest("base64");
    },
  });
}

/**
 * Normalizes query or form parameters into flat key/value pairs for OAuth 1.0a signing.
 */
function normalizeOAuth1Params(params = {}) {
  const clean = {};
  if (!params || typeof params !== "object") return clean;

  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    clean[k] = Array.isArray(v) ? v.join(",") : String(v);
  }
  return clean;
}

/**
 * Builds an OAuth 1.0a Authorization header (HMAC-SHA1), signing base URL + query/form parameters.
 * Never logs or exposes credentials.
 */
function getOAuth1Header(url, method, token = null, tokenSecret = null, params = {}) {
  const oauth = getOAuth1Signer();
  if (!oauth) return null;

  // Separate any inline query parameters from baseUrl so oauth-1.0a signs cleanly without duplication
  const parsed = new URL(url);
  const combinedParams = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    combinedParams[k] = v;
  }
  Object.assign(combinedParams, normalizeOAuth1Params(params));

  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  const requestData = {
    url: baseUrl,
    method: method.toUpperCase(),
    data: combinedParams,
  };

  if (token && tokenSecret) {
    return oauth.toHeader(
      oauth.authorize(requestData, {
        key: token,
        secret: tokenSecret,
      })
    );
  }

  return oauth.toHeader(oauth.authorize(requestData));
}

/**
 * Step 1 of 3-legged OAuth 1.0a flow: obtain temporary request token.
 * Endpoint: POST https://api.x.com/oauth/request_token
 */
async function requestOAuth1RequestToken(callbackUrl) {
  const signer = getOAuth1Signer();
  if (!signer) {
    const err = new Error(
      "X_ADS_CONSUMER_KEY and X_ADS_CONSUMER_SECRET must be configured in environment or Admin Portal for OAuth 1.0a Ads authorization."
    );
    err.errorCode = "MISSING_CONSUMER_KEYS";
    throw err;
  }

  if (!callbackUrl) {
    const err = new Error("Callback URL is required for OAuth 1.0a Ads authorization.");
    err.errorCode = "MISSING_CALLBACK_URL";
    throw err;
  }

  const requestData = {
    url: X_OAUTH1_REQUEST_TOKEN_URL,
    method: "POST",
    data: { oauth_callback: callbackUrl },
  };
  const authHeader = signer.toHeader(signer.authorize(requestData));

  try {
    const response = await axios.post(
      X_OAUTH1_REQUEST_TOKEN_URL,
      `oauth_callback=${encodeURIComponent(callbackUrl)}`,
      {
        headers: {
          ...authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        timeout: 15000,
      }
    );

    const parsed = new URLSearchParams(String(response.data));
    const oauthToken = parsed.get("oauth_token");
    const oauthTokenSecret = parsed.get("oauth_token_secret");
    const callbackConfirmed = parsed.get("oauth_callback_confirmed");

    if (!oauthToken || !oauthTokenSecret || callbackConfirmed !== "true") {
      throw new Error("X did not confirm the OAuth 1.0a request token or callback URL.");
    }

    return {
      oauthToken,
      oauthTokenSecret,
      callbackConfirmed: true,
    };
  } catch (err) {
    const code = err.response?.data?.errors?.[0]?.code;
    const msg =
      err.response?.data?.errors?.[0]?.message ||
      (typeof err.response?.data === "string" && err.response.data) ||
      err.message;

    const wrapped = new Error(`X OAuth 1.0a request_token failed: ${msg}`);
    wrapped.status = err.response?.status;
    wrapped.response = err.response;
    if (code === 415) {
      wrapped.errorCode = "CALLBACK_URL_NOT_APPROVED";
    } else if (err.response?.status === 401 || code === 32 || code === 215) {
      wrapped.errorCode = "INVALID_CONSUMER_CREDENTIALS";
    }
    throw wrapped;
  }
}

/**
 * Step 2 of 3-legged OAuth 1.0a flow: build user authorization redirect URL.
 */
function getOAuth1AuthorizeUrl(oauthToken) {
  if (!oauthToken) {
    throw new Error("OAuth 1.0a request token is required.");
  }
  return `${X_OAUTH1_AUTHORIZE_URL}?oauth_token=${encodeURIComponent(oauthToken)}`;
}

/**
 * Step 3 of 3-legged OAuth 1.0a flow: exchange authorized verifier for user-context access token & secret.
 * Endpoint: POST https://api.x.com/oauth/access_token
 */
async function exchangeOAuth1AccessToken(oauthToken, oauthTokenSecret, oauthVerifier) {
  const signer = getOAuth1Signer();
  if (!signer) {
    const err = new Error("X_ADS_CONSUMER_KEY and X_ADS_CONSUMER_SECRET are not configured.");
    err.errorCode = "MISSING_CONSUMER_KEYS";
    throw err;
  }

  const requestData = {
    url: X_OAUTH1_ACCESS_TOKEN_URL,
    method: "POST",
    data: { oauth_verifier: oauthVerifier },
  };
  const authHeader = signer.toHeader(
    signer.authorize(requestData, {
      key: oauthToken,
      secret: oauthTokenSecret,
    })
  );

  try {
    const response = await axios.post(
      X_OAUTH1_ACCESS_TOKEN_URL,
      `oauth_verifier=${encodeURIComponent(oauthVerifier)}`,
      {
        headers: {
          ...authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        timeout: 15000,
      }
    );

    const parsed = new URLSearchParams(String(response.data));
    const accessToken = parsed.get("oauth_token");
    const accessTokenSecret = parsed.get("oauth_token_secret");
    const userId = parsed.get("user_id");
    const screenName = parsed.get("screen_name");

    if (!accessToken || !accessTokenSecret) {
      throw new Error("X did not return user-context OAuth 1.0a access tokens.");
    }

    return {
      oauthToken: accessToken,
      oauthTokenSecret: accessTokenSecret,
      userId,
      screenName,
    };
  } catch (err) {
    const msg =
      err.response?.data?.errors?.[0]?.message ||
      (typeof err.response?.data === "string" && err.response.data) ||
      err.message;
    const wrapped = new Error(`X OAuth 1.0a access_token exchange failed: ${msg}`);
    wrapped.status = err.response?.status;
    wrapped.response = err.response;
    throw wrapped;
  }
}

module.exports = {
  X_OAUTH1_REQUEST_TOKEN_URL,
  X_OAUTH1_AUTHORIZE_URL,
  X_OAUTH1_ACCESS_TOKEN_URL,
  getOAuth1Signer,
  normalizeOAuth1Params,
  getOAuth1Header,
  requestOAuth1RequestToken,
  getOAuth1AuthorizeUrl,
  exchangeOAuth1AccessToken,
};
