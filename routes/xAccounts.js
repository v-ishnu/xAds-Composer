const express = require("express");
const router = express.Router();
const xAccountsController = require("../controller/xAccounts");
const { requireAuth, loadActiveXAccount } = require("../middleware/auth");

// Step 1: Start OAuth 2.0 PKCE connection (requires authenticated platform user)
router.get("/connect", requireAuth, xAccountsController.startOAuth);

// Separate Ads Authorization Flows (OAuth 1.0a User Context for classic Ads v12 / OAuth 2.0 Ads scopes for MCP)
router.get("/ads/connect", requireAuth, xAccountsController.startAdsOAuth1);
router.get("/ads/connect-oauth2", requireAuth, xAccountsController.startAdsOAuth2);

// Step 3: OAuth callback from X (dispatches OAuth 1.0a and OAuth 2.0 callbacks on registered redirect URI)
router.get("/callback", xAccountsController.oauthCallback);

// Account management routes
router.get("/", requireAuth, xAccountsController.listAccounts);
router.post("/:id/select", requireAuth, xAccountsController.setActiveAccount);
router.post("/:id/sync", requireAuth, xAccountsController.syncAccount);
router.delete("/:id", requireAuth, xAccountsController.disconnectAccount);
router.get(
  "/diagnostics",
  requireAuth,
  loadActiveXAccount,
  xAccountsController.getIntegrationDiagnostics
);

module.exports = router;
