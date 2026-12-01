const mongoose = require("mongoose");

const oauthStateSchema = new mongoose.Schema(
  {
    flowType: {
      type: String,
      enum: ["oauth2", "oauth2_ads", "oauth1"],
      default: "oauth2",
      index: true,
    },
    state: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    codeVerifier: {
      type: String,
      default: null,
    },
    oauthTokenSecret: {
      type: String,
      default: null,
    },
    targetConnectedAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ConnectedXAccount",
      default: null,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    redirectUri: {
      type: String,
      required: true,
    },
    scopes: {
      type: [String],
      default: ["users.read", "tweet.read", "tweet.write", "offline.access"],
    },
    used: {
      type: Boolean,
      default: false,
      index: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expires: 0 }, // MongoDB automatic TTL cleanup
    },
  },
  {
    timestamps: true,
  }
);

const OAuthState = mongoose.model("OAuthState", oauthStateSchema);

module.exports = OAuthState;

