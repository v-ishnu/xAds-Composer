const session = require("express-session");
const mongoose = require("mongoose");
const { connectDB } = require("./database");

const DEFAULT_TTL_SECONDS = 14 * 24 * 60 * 60;

/**
 * Lightweight MongoDB session store backed by the active Mongoose connection.
 * Uses the same "sessions" collection schema as connect-mongo while safely
 * supporting per-request Mongoose reconnections in serverless/Workers runtimes.
 */
class MongooseSessionStore extends session.Store {
  constructor(options = {}) {
    super();
    this.collectionName = options.collectionName || "sessions";
    this.ttlSeconds = options.ttl || DEFAULT_TTL_SECONDS;
    this.ttlIndexEnsured = false;
  }

  async getCollection() {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      await connectDB();
    }
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      throw new Error("MongoDB connection is not active for session store");
    }
    const collection = mongoose.connection.db.collection(this.collectionName);
    if (!this.ttlIndexEnsured) {
      this.ttlIndexEnsured = true;
      await collection
        .createIndex({ expires: 1 }, { expireAfterSeconds: 0 })
        .catch(() => {});
    }
    return collection;
  }

  computeExpires(sess) {
    if (sess && sess.cookie && sess.cookie.expires) {
      return new Date(sess.cookie.expires);
    }
    return new Date(Date.now() + this.ttlSeconds * 1000);
  }

  get(sid, callback) {
    this.getCollection()
      .then((col) => col.findOne({ _id: sid }))
      .then((doc) => {
        if (!doc) return callback(null, null);
        if (doc.expires && new Date(doc.expires) <= new Date()) {
          return this.destroy(sid, () => callback(null, null));
        }
        const parsed =
          typeof doc.session === "string"
            ? JSON.parse(doc.session)
            : doc.session;
        return callback(null, parsed);
      })
      .catch((err) => callback(err));
  }

  set(sid, sess, callback) {
    const expires = this.computeExpires(sess);
    const serialized = JSON.stringify(sess);
    this.getCollection()
      .then((col) =>
        col.updateOne(
          { _id: sid },
          { $set: { session: serialized, expires } },
          { upsert: true }
        )
      )
      .then(() => callback(null))
      .catch((err) => callback(err));
  }

  destroy(sid, callback) {
    this.getCollection()
      .then((col) => col.deleteOne({ _id: sid }))
      .then(() => callback && callback(null))
      .catch((err) => callback && callback(err));
  }

  touch(sid, sess, callback) {
    const expires = this.computeExpires(sess);
    this.getCollection()
      .then((col) => col.updateOne({ _id: sid }, { $set: { expires } }))
      .then(() => callback && callback(null))
      .catch((err) => callback && callback(err));
  }
}

module.exports = MongooseSessionStore;
