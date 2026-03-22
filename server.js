// server.js — Node.js + Express + WebSocket backend
// Run: node server.js

import express        from "express";
import cors           from "cors";
import path           from "path";
import { fileURLToPath } from "url";
import dotenv         from "dotenv";
import { createServer }  from "http";
import { WebSocketServer } from "ws";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const app        = express();
const httpServer = createServer(app);
const wss        = new WebSocketServer({ server: httpServer });

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// ── CONFIG ────────────────────────────────────────────────────────
const WHATSAPP_TOKEN  = process.env.WHATSAPP_TOKEN  || "YOUR_TOKEN";
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || "YOUR_PHONE_NUMBER_ID";
const GRAPH_VERSION   = "v22.0";
// ─────────────────────────────────────────────────────────────────

// Store active call sessions: callId → { browserId, to }
const activeCalls    = new Map();
// Store browser WebSocket connections: browserId → ws
const browserClients = new Map();

// ── WebSocket ─────────────────────────────────────────────────────
wss.on("connection", (ws) => {
  let browserId = null;

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw);

      // Browser registers itself with a unique ID
      if (msg.type === "register") {
        browserId = msg.id;
        browserClients.set(browserId, ws);
        console.log(`🌐 Browser registered: ${browserId}`);
        ws.send(JSON.stringify({ type: "registered", id: browserId }));
      }
    } catch (e) {
      console.error("WS parse error:", e.message);
    }
  });

  ws.on("close", () => {
    if (browserId) {
      browserClients.delete(browserId);
      console.log(`🔌 Browser disconnected: ${browserId}`);
    }
  });
});

// Helper: push message to browser over WebSocket
function notifyBrowser(browserId, payload) {
  const ws = browserClients.get(browserId);
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

// ── POST /start-call ──────────────────────────────────────────────
app.post("/start-call", async (req, res) => {
  const { to, sdpOffer, browserId } = req.body;

  if (!to || !sdpOffer) {
    return res.status(400).json({ error: { message: "Missing 'to' or 'sdpOffer'" } });
  }

  try {
    const metaRes = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/calls`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${WHATSAPP_TOKEN}`,
          "Content-Type":  "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to,
          type: "offer",
          session: { sdp: sdpOffer, sdp_type: "offer" }
        })
      }
    );

    const data = await metaRes.json();
    console.log("Meta /calls response:", JSON.stringify(data, null, 2));

    if (metaRes.ok) {
      const callId = data.calls?.[0]?.id || data.call_id;

      // Register call so webhook can route SDP answer back to this browser
      if (callId && browserId) {
        activeCalls.set(callId, { browserId, to });
        console.log(`📞 Call registered: ${callId} → browser ${browserId}`);
      }

      return res.json({ success: true, call_id: callId, call_status: data.status || "initiated" });
    } else {
      return res.status(metaRes.status).json({ error: data.error });
    }
  } catch (err) {
    return res.status(500).json({ error: { message: err.message } });
  }
});

// ── POST /webhook ─────────────────────────────────────────────────
app.post("/webhook", (req, res) => {
  const body = req.body;
  console.log("📲 Webhook:", JSON.stringify(body, null, 2));

try {
  for (const entry of (body?.entry || [])) {
    for (const change of (entry?.changes || [])) {
      const value = change?.value;

      // ── Handle call events (connect/terminate + SDP answer) ──
      for (const call of (value?.calls || [])) {
        const callId  = call?.id;
        const event   = call?.event;   // "connect" | "terminate"
        const session = call?.session;
        const status  = call?.status;

        console.log(`📞 Call ${callId} event: ${event}`);

        const callSession = activeCalls.get(callId);
        if (!callSession) continue;
        const { browserId } = callSession;

        // "connect" event carries the SDP answer → forward to browser
        if (event === "connect" && session?.sdp) {
          console.log("✅ Forwarding SDP answer to browser");
          notifyBrowser(browserId, {
            type:    "sdp_answer",
            callId,
            sdp:     session.sdp,
            sdpType: session.sdp_type || "answer"
          });
        }

        // "terminate" = call ended
        if (event === "terminate") {
          notifyBrowser(browserId, { type: "call_ended", callId, status: "ended" });
          activeCalls.delete(callId);
        }
      }

      // ── Handle status updates (RINGING, ACCEPTED) ──
      for (const s of (value?.statuses || [])) {
        const callId = s?.id;
        const status = s?.status;
        console.log(`📊 Status update: ${status}`);

        const callSession = activeCalls.get(callId);
        if (!callSession) continue;
        notifyBrowser(callSession.browserId, { type: "call_status", callId, status });
      }
    }
  }
} catch (e) {
  console.error("Webhook error:", e.message);
}

  res.sendStatus(200);
});

// ── GET /webhook — Meta verification ─────────────────────────────
app.get("/webhook", (req, res) => {
  const VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || "my_verify_token";
  const mode      = req.query["hub.mode"];
  const token     = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("✅ Webhook verified");
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// ── POST /request-permission ──────────────────────────────────────
app.post("/request-permission", async (req, res) => {
  const { to } = req.body;

  const metaRes = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type":  "application/json"
      },
      body: JSON.stringify({
  messaging_product: "whatsapp",
  to,
  type: "interactive",
  interactive: {
    type: "call_permission_request",
    action: { name: "call_permission_request" },
    body: { text: "Can we call you on WhatsApp for support?" }
  }
})
    }
  );

  const data = await metaRes.json();
  console.log("Permission response:", JSON.stringify(data, null, 2));
  res.status(metaRes.ok ? 200 : metaRes.status).json(data);
});

// ── POST /end-call ────────────────────────────────────────────────
app.post("/end-call", async (req, res) => {
  const { callId } = req.body;
  if (!callId) return res.status(400).json({ error: "Missing callId" });

  const metaRes = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/calls/${callId}`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type":  "application/json"
      },
      body: JSON.stringify({ action: "terminate" })
    }
  );

  const data = await metaRes.json();
  activeCalls.delete(callId);
  res.status(metaRes.ok ? 200 : metaRes.status).json(data);
});

httpServer.listen(3000, () => console.log("✅ Server running on http://localhost:3000"));