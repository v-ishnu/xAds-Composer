const mongoose = require("mongoose");
const User = require("../models/user");

function isCloudflareWorkers() {
  return (
    typeof WebSocketPair !== "undefined" ||
    (typeof navigator !== "undefined" &&
      typeof navigator.userAgent === "string" &&
      navigator.userAgent.includes("Cloudflare-Workers"))
  );
}

if (!isCloudflareWorkers()) {
  try {
    require("dotenv").config();
  } catch (_) {
    // Ignore when .env is absent
  }
}

let mongoMemoryServerInstance = null;
let connectingPromise = null;
let disconnectingPromise = null;
let superAdminSeeded = false;

async function connectDB() {
  if (disconnectingPromise) {
    await disconnectingPromise.catch(() => {});
  }

  if (mongoose.connection.readyState === 1) {
    if (!superAdminSeeded) {
      await seedSuperAdmin();
    }
    return;
  }

  if (connectingPromise) {
    return connectingPromise;
  }

  connectingPromise = (async () => {
    const uri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/x-composer";

    try {
      // Attempt standard connection
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: isCloudflareWorkers() ? 8000 : 2500,
      });
      console.log(`[Database] Connected successfully to MongoDB`);
    } catch (err) {
      console.warn(`[Database] Primary MongoDB connection failed (${err.message}).`);

      if (isCloudflareWorkers()) {
        throw err;
      }

      // In local Node.js development when local mongod is not running, spin up MongoMemoryServer
      try {
        console.log("[Database] Initializing in-memory MongoDB fallback instance...");
        const memPkg = "mongodb-memory-server";
        const { MongoMemoryServer } = require(memPkg);
        mongoMemoryServerInstance = await MongoMemoryServer.create();
        const inMemoryUri = mongoMemoryServerInstance.getUri();

        await mongoose.connect(inMemoryUri);
        console.log(`[Database] Connected to in-memory MongoDB: ${inMemoryUri}`);
      } catch (memErr) {
        console.error(
          "[Database] Fatal: Failed to connect to both primary and fallback MongoDB:",
          memErr.message
        );
        throw memErr;
      }
    }

    await seedSuperAdmin();
  })();

  try {
    await connectingPromise;
  } finally {
    connectingPromise = null;
  }
}

async function seedSuperAdmin() {
  if (superAdminSeeded) return;
  try {
    const adminEmail = (process.env.SUPER_ADMIN_EMAIL || "admin@xcomposer.local").toLowerCase().trim();
    const adminPassword = process.env.SUPER_ADMIN_PASSWORD || "AdminPass123!";
    const adminName = process.env.SUPER_ADMIN_NAME || "Super Admin";

    const existingAdmin = await User.findOne({
      $or: [{ role: "super_admin" }, { email: adminEmail }],
    });

    if (!existingAdmin) {
      const passwordHash = await User.hashPassword(adminPassword);
      await User.create({
        name: adminName,
        email: adminEmail,
        passwordHash,
        role: "super_admin",
        status: "active",
        emailVerified: true,
      });
      console.log(`[Database] Default Super Admin seeded successfully: ${adminEmail}`);
    }
    superAdminSeeded = true;
  } catch (err) {
    console.error("[Database] Error seeding Super Admin:", err.message);
  }
}

async function disconnectDB() {
  if (mongoose.connection.readyState === 0) {
    return;
  }
  if (disconnectingPromise) {
    return disconnectingPromise;
  }
  disconnectingPromise = (async () => {
    try {
      await mongoose.disconnect();
      if (mongoMemoryServerInstance) {
        await mongoMemoryServerInstance.stop();
      }
    } finally {
      disconnectingPromise = null;
    }
  })();
  return disconnectingPromise;
}

module.exports = {
  connectDB,
  disconnectDB,
};

