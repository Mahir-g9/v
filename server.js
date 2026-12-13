import express from "express";
import cors from "cors";

const app = express();
const PORT = process.env.PORT || 3000;
const SPEKO_BASE = process.env.SPEKO_BASE || "https://api.speko.dev";
const KEY = process.env.SPEKO_API_KEY || "";

app.use(cors());

app.all("/api/speko/*", express.raw({ type: "*/*", limit: "25mb" }), async (req, res) => {
  const target = SPEKO_BASE + req.originalUrl.replace(/^\/api\/speko/, "");
  const headers = { ...req.headers };
  ["host", "content-length", "origin", "referer", "accept-encoding"].forEach(h => delete headers[h]);
  if (KEY) headers.authorization = `Bearer ${KEY}`;

  try {
    const r = await fetch(target, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : req.body,
    });
    r.headers.forEach((v, k) => {
      if (!["content-encoding", "transfer-encoding", "connection"].includes(k.toLowerCase())) res.setHeader(k, v);
    });
    res.status(r.status).send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(502).json({ error: "proxy failed", detail: String(e) });
  }
});

app.use(express.static("public"));
app.listen(PORT, () => console.log("listening on " + PORT));
