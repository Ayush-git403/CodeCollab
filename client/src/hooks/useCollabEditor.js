import { useRef, useCallback, useEffect } from "react";
import * as Y from "yjs";
import * as awarenessProtocol from "y-protocols/awareness";
import { socket } from "../socket";

const toBytes   = (d) => (d instanceof Uint8Array ? d : new Uint8Array(d));
const safeColor = (c) => (/^#[0-9a-fA-F]{6}$/.test(c || "") ? c : "#58A6FF");
const safeName  = (n) =>
  String(n || "Guest").replace(/[^\w .-]/g, "").slice(0, 24) || "Guest";

// y-monaco only adds class names to remote cursors. The colours come from here.
function cursorCss(awareness, myId) {
  let css = "";
  awareness.getStates().forEach((state, id) => {
    if (id === myId || !state.user) return;
    const c = safeColor(state.user.color);
    const n = safeName(state.user.name);
    css += `
.yRemoteSelection-${id} { background-color: ${c}44; }
.yRemoteSelectionHead-${id} { position: absolute; border-left: 2px solid ${c}; height: 100%; box-sizing: border-box; }
.yRemoteSelectionHead-${id}::after { position: absolute; content: "${n}"; left: -2px; top: -1.5em; background: ${c}; color: #0D1117; font: 700 10px/1.3 -apple-system, sans-serif; padding: 1px 5px; border-radius: 3px 3px 3px 0; white-space: nowrap; pointer-events: none; z-index: 20; }`;
  });
  return css;
}

export default function useCollabEditor({ roomId, username, color, onText }) {
  const sessionRef   = useRef(null);
  const seqRef       = useRef(0);
  const lastRef      = useRef(null); // { editor, filename } for reconnects
  const attachingRef = useRef(false);
  const onTextRef    = useRef(onText);
  useEffect(() => { onTextRef.current = onText; });

  const detach = useCallback(() => {
    seqRef.current += 1;        // cancels any attach still in flight
    attachingRef.current = false;
    lastRef.current = null;

    const s = sessionRef.current;
    if (!s) return;
    sessionRef.current = null;

    try { awarenessProtocol.removeAwarenessStates(s.awareness, [s.doc.clientID], "local"); } catch {}
    s.cleanups.forEach((fn) => { try { fn(); } catch {} });
    try { s.binding.destroy(); } catch {}
    try { s.awareness.destroy(); } catch {}
    try { s.doc.destroy(); } catch {}
    socket.emit("collab_leave", { roomId, filename: s.filename });
  }, [roomId]);

  // Returns true (live), false (failed: fall back to basic sync), null (superseded)
  const attach = useCallback(async ({ editor, filename }) => {
    detach();
    lastRef.current = { editor, filename };
    const seq   = ++seqRef.current;
    const stale = () => seq !== seqRef.current;
    attachingRef.current = true;

    const unlock = () => { try { editor.updateOptions({ readOnly: false }); } catch {} };
    const finish = (ok) => {
      if (!stale()) attachingRef.current = false;
      if (!ok) unlock();
      return ok;
    };

    try { editor.updateOptions({ readOnly: true }); } catch { return finish(false); }

    // 1) Join the file and receive the full current state
    const res = await new Promise((resolve) => {
      socket.timeout(8000).emit(
        "collab_join",
        { roomId, filename },
        (err, r) => resolve(err ? null : r)
      );
    });
    if (stale()) return null;
    if (!res?.ok) return finish(false);

    const doc = new Y.Doc();
    Y.applyUpdate(doc, toBytes(res.update), "remote");

    // 2) Load the editor binding only when needed
    const { MonacoBinding } = await import("y-monaco");
    if (stale()) { doc.destroy(); return null; }

    const model = editor.getModel();
    if (!model) { doc.destroy(); return finish(false); }
    model.setEOL(0); // LF, so editor offsets match the shared text

    const ytext     = doc.getText("content");
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalStateField("user", { name: username, color });

    const binding = new MonacoBinding(ytext, model, new Set([editor]), awareness);

    // 3) Wire the network both ways
    const onDocUpdate = (update, origin) => {
      if (origin === "remote") return; // came from the server, don't echo it back
      socket.emit("collab_update", { roomId, filename, update });
    };
    doc.on("update", onDocUpdate);

    const onRemoteUpdate = (msg) => {
      if (msg.filename !== filename) return;
      Y.applyUpdate(doc, toBytes(msg.update), "remote");
    };
    socket.on("collab_update", onRemoteUpdate);

    const onAwarenessLocal = ({ added, updated, removed }, origin) => {
      if (origin === "remote") return;
      socket.emit("collab_awareness", {
        roomId, filename,
        update: awarenessProtocol.encodeAwarenessUpdate(
          awareness, added.concat(updated, removed)
        ),
      });
    };
    awareness.on("update", onAwarenessLocal);

    const onRemoteAwareness = (msg) => {
      if (msg.filename !== filename) return;
      awarenessProtocol.applyAwarenessUpdate(awareness, toBytes(msg.update), "remote");
    };
    socket.on("collab_awareness", onRemoteAwareness);

    const onQuery = (msg) => {
      if (msg.filename !== filename) return;
      socket.emit("collab_awareness", {
        roomId, filename,
        update: awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]),
      });
    };
    socket.on("collab_awareness_query", onQuery);

    // 4) Remote cursor colours
    const styleEl = document.createElement("style");
    document.head.appendChild(styleEl);
    const restyle = () => { styleEl.textContent = cursorCss(awareness, doc.clientID); };
    awareness.on("change", restyle);

    // 5) Tell the page about every text change (cache, terminal copy, server memory)
    const onYText = (event, txn) => {
      onTextRef.current?.(filename, ytext.toString(), txn.local);
    };
    ytext.observe(onYText);

    sessionRef.current = {
      filename, doc, awareness, binding,
      cleanups: [
        () => doc.off("update", onDocUpdate),
        () => ytext.unobserve(onYText),
        () => socket.off("collab_update", onRemoteUpdate),
        () => awareness.off("update", onAwarenessLocal),
        () => awareness.off("change", restyle),
        () => socket.off("collab_awareness", onRemoteAwareness),
        () => socket.off("collab_awareness_query", onQuery),
        () => styleEl.remove(),
      ],
    };

    onTextRef.current?.(filename, ytext.toString(), false);
    unlock();
    return finish(true);
  }, [detach, roomId, username, color]);

  // After a reconnect (or a server restart) start from a fresh copy of the server's
  useEffect(() => {
    const onConnect = () => {
      if (lastRef.current) attach(lastRef.current);
    };
    socket.on("connect", onConnect);
    return () => socket.off("connect", onConnect);
  }, [attach]);

  useEffect(() => () => detach(), [detach]);

  return {
    attach,
    detach,
    boundFile: () => sessionRef.current?.filename ?? null,
    isLive:    () => !!sessionRef.current || attachingRef.current,
  };
}