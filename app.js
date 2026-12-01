const express = require("express");
const path = require("path");
const session = require("express-session");
const mongoose = require("mongoose");
const MongooseSessionStore = require("./util/mongooseSessionStore");
const isCloudflareWorkers =
  typeof WebSocketPair !== "undefined" ||
  (typeof navigator !== "undefined" &&
    typeof navigator.userAgent === "string" &&
    navigator.userAgent.includes("Cloudflare-Workers"));

if (!isCloudflareWorkers) {
  try {
    require("dotenv").config();
  } catch (_) {}
}

const { connectDB } = require("./util/database");

// Route modules
const authRoutes = require("./routes/auth");
const adminRoutes = require("./routes/admin");
const xAccountRoutes = require("./routes/xAccounts");
const adAccountRoutes = require("./routes/adAccounts");
const campaignRoutes = require("./routes/campaigns");
const lineItemRoutes = require("./routes/lineItems");
const targetingRoutes = require("./routes/targeting");
const creativeRoutes = require("./routes/creatives");
const analyticsRoutes = require("./routes/analytics");
const postRoutes = require("./routes/post");

const app = express();
const PORT = process.env.PORT || 3000;

// Trust Cloudflare / reverse-proxy headers (required for secure cookies behind HTTPS proxies)
app.set("trust proxy", 1);

// Pre-bundled HTML views map (used in Cloudflare Workers where local fs isn't bundled)
let bundledHtmlViews = null;
function setHtmlViews(viewsMap) {
  bundledHtmlViews = viewsMap;
}

function sendHtmlView(res, filename) {
  if (bundledHtmlViews && bundledHtmlViews[filename]) {
    return res.type("html").send(bundledHtmlViews[filename]);
  }
  return res.sendFile(path.join(__dirname, "views", filename));
}

// Body Parsers
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

// Static Assets (handled by Workers Static Assets in Cloudflare; Express fallback in Node.js)
if (!isCloudflareWorkers && typeof __dirname !== "undefined") {
  app.use(express.static(path.join(__dirname, "public")));
}

// Health check endpoint (attempts lazy DB connection if not yet connected)
app.get("/health", async (req, res) => {
  if (mongoose.connection.readyState !== 1) {
    try {
      await connectDB();
    } catch (err) {
      return res.status(503).json({
        status: "degraded",
        timestamp: new Date().toISOString(),
        database: "disconnected",
        error: err.message,
      });
    }
  }
  return res.json({
    status: "healthy",
    timestamp: new Date().toISOString(),
    database: mongoose.connection.readyState === 1 ? "connected" : "disconnected",
  });
});

// Ensure database connection is active before session/API handling (needed in serverless/Workers)
app.use(async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      await connectDB();
    }
    next();
  } catch (err) {
    next(err);
  }
});

// Lazy Session Configuration (ensures env secrets and MongoDB client are initialized first)
let sessionMiddleware = null;
function getSessionMiddleware() {
  if (!sessionMiddleware) {
    sessionMiddleware = session({
      secret:
        process.env.SESSION_SECRET ||
        "super-secret-session-key-at-least-32-chars-long",
      resave: false,
      saveUninitialized: false,
      store: new MongooseSessionStore({
        ttl: 14 * 24 * 60 * 60, // 14 days
      }),
      cookie: {
        httpOnly: true,
        secure: "auto",
        sameSite: "lax",
        maxAge: 14 * 24 * 60 * 60 * 1000,
      },
    });
  }
  return sessionMiddleware;
}

app.use((req, res, next) => getSessionMiddleware()(req, res, next));

// View Routes
app.get("/", (req, res) => {
  if (req.session && req.session.userId) {
    return res.redirect("/dashboard");
  }
  return res.redirect("/login");
});

app.get("/login", (req, res) => {
  if (req.session && req.session.userId) {
    return res.redirect("/dashboard");
  }
  return sendHtmlView(res, "login.html");
});

app.get("/register", (req, res) => {
  return sendHtmlView(res, "register.html");
});

app.get("/dashboard", (req, res) => {
  if (!req.session || !req.session.userId) {
    return res.redirect("/login");
  }
  return sendHtmlView(res, "dashboard.html");
});

// API Routes
app.use("/api/auth", authRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/x-accounts", xAccountRoutes);
app.use("/api/ad-accounts", adAccountRoutes);
app.use("/api/campaigns", campaignRoutes);
app.use("/api/line-items", lineItemRoutes);
app.use("/api/targeting", targetingRoutes);
app.use("/api/creatives", creativeRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/posts", postRoutes);

// Central Error Handler
app.use((err, req, res, next) => {
  console.error("[Server Error]", err.stack || err);
  const status = err.status || 500;
  res.status(status).json({
    success: false,
    error: err.message || "An unexpected server error occurred",
  });
});

// Start Server
async function start(port = (process.env.PORT || 3000)) {
  try {
    await connectDB();
    const server = app.listen(port, () => {
      console.log(`=================================================`);
      console.log(`𝕏 Composer Platform running on port: ${port}`);
      console.log(`URL: http://localhost:${port}`);
      console.log(`=================================================`);
    });
    return server;
  } catch (err) {
    console.error("Failed to start application:", err);
    process.exit(1);
  }
}

if (require.main === module) {
  start();
}

module.exports = { app, start, setHtmlViews };
