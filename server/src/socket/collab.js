const Y  = require("yjs");
const db = require("../models"); // same require as your revisions.js

// One live Y.Doc per open file. key = "roomId::filename"
const docs = new Map();

const keyOf  = (roomId, filename) => `${roomId}::${filename}`;
const roomOf = (key) => `doc:${key}`;
const sleep  = (ms) => new Promise((r) => setTimeout(r, ms));

function getEntry(roomId, filename) {
  const key      = keyOf(roomId, filename);
  const existing = docs.get(key);
  if (existing) return existing;

  const entry = {
    key, roomId, filename,
    doc: new Y.Doc(), timer: null, dirty: false, ready: null,
  };
  docs.set(key, entry);

  entry.ready = (async () => {
    try {
      // A just-created file may not be in the DB yet, so retry briefly
      let row = null;
      for (let i = 0; i < 5 && !row; i++) {
        const r = await db.query(
          "SELECT content FROM files WHERE room_id = $1 AND filename = $2",
          [roomId, filename]
        );
        row = r.rows[0] || null;
        if (!row) await sleep(300);
      }
      if (!row) throw new Error("file not found in database");

      // LF only, so editor offsets match the shared text exactly
      const text = (row.content || "").replace(/\r\n/g, "\n");
      if (text) entry.doc.getText("content").insert(0, text);
      return true;
    } catch (err) {
      console.error(`collab load failed (${filename}):`, err.message);
      if (docs.get(entry.key) === entry) docs.delete(entry.key);
      return false;
    }
  })();

  return entry;
}

async function persist(entry) {
  if (!entry.dirty) return;
  entry.dirty = false;
  try {
    await db.query(
      `UPDATE files SET content = $1, saved_at = NOW()
       WHERE room_id = $2 AND filename = $3`,
      [entry.doc.getText("content").toString(), entry.roomId, entry.filename]
    );
  } catch (err) {
    entry.dirty = true;
    console.error("collab persist error:", err.message);
  }
}

function schedulePersist(entry) {
  entry.dirty = true;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => persist(entry), 1500);
}

// When the last person leaves a file, save it and free the memory
async function evictIfEmpty(io, key) {
  const entry = docs.get(key);
  if (!entry) return;

  const occupied = () =>
    (io.sockets.adapter.rooms.get(roomOf(key))?.size || 0) > 0;
  if (occupied()) return;

  clearTimeout(entry.timer);
  await persist(entry);

  if (occupied() || docs.get(key) !== entry) return;
  docs.delete(key);
  entry.doc.destroy();
}

module.exports = function registerCollab(io, socket) {
  const leftKeys = [];

  // Client opens a file for live editing; reply with the full current state
  socket.on("collab_join", async ({ roomId, filename } = {}, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    if (!roomId || !filename) return reply({ ok: false, error: "bad request" });

    const entry = getEntry(roomId, filename);
    socket.join(roomOf(entry.key)); // join first so the doc can't be evicted under us

    const ok = await entry.ready;
    if (!ok) {
      socket.leave(roomOf(entry.key));
      return reply({ ok: false, error: "load failed" });
    }

    reply({ ok: true, update: Y.encodeStateAsUpdate(entry.doc) });
    // Ask people already in the file to re-announce their cursors
    socket.to(roomOf(entry.key)).emit("collab_awareness_query", { filename });
  });

  // A keystroke (as a small mergeable update)
  socket.on("collab_update", ({ roomId, filename, update } = {}) => {
    const key   = keyOf(roomId, filename);
    const entry = docs.get(key);
    if (!entry || !socket.rooms.has(roomOf(key))) return;

    try {
      Y.applyUpdate(entry.doc, new Uint8Array(update));
    } catch (err) {
      return console.error("collab update error:", err.message);
    }
    socket.to(roomOf(key)).emit("collab_update", { filename, update });
    schedulePersist(entry);
  });

  // Cursor / selection positions (relay only)
  socket.on("collab_awareness", ({ roomId, filename, update } = {}) => {
    const key = keyOf(roomId, filename);
    if (!socket.rooms.has(roomOf(key))) return;
    socket.to(roomOf(key)).emit("collab_awareness", { filename, update });
  });

  socket.on("collab_leave", ({ roomId, filename } = {}) => {
    const key = keyOf(roomId, filename);
    socket.leave(roomOf(key));
    evictIfEmpty(io, key);
  });

  // Sent by clients after a successful rename, so the live doc follows the file
  socket.on("collab_rename", ({ roomId, oldName, newName } = {}) => {
    const oldKey = keyOf(roomId, oldName);
    const newKey = keyOf(roomId, newName);
    const entry  = docs.get(oldKey);
    if (!entry || docs.has(newKey)) return;

    docs.delete(oldKey);
    entry.key      = newKey;
    entry.filename = newName;
    docs.set(newKey, entry);
    schedulePersist(entry);
  });

  // Runs alongside your existing delete_file handler
  socket.on("delete_file", ({ roomId, filename } = {}) => {
    const key   = keyOf(roomId, filename);
    const entry = docs.get(key);
    if (!entry) return;

    clearTimeout(entry.timer);
    docs.delete(key);
    io.in(roomOf(key)).socketsLeave(roomOf(key));
    entry.doc.destroy();
  });

  socket.on("disconnecting", () => {
    for (const room of socket.rooms) {
      if (room.startsWith("doc:")) leftKeys.push(room.slice(4));
    }
  });
  socket.on("disconnect", () => {
    leftKeys.forEach((key) => evictIfEmpty(io, key));
  });
};