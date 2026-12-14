import express from "express";
import cors from "cors";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ffmpegPath from "ffmpeg-static";

const app = express();
const PORT = process.env.PORT || 3000;
const SPEKO_BASE = (process.env.SPEKO_BASE || "https://api.speko.dev/v1").replace(/^https?:\/\/router\.speko\.dev(?:\/v1)?\/?$/i, "https://api.speko.dev/v1").replace(/\/+$/, "");
const KEY = process.env.SPEKO_API_KEY || "";

app.use(cors());

async function convertToMp3(input) {
  if (!ffmpegPath) throw new Error("FFmpeg binary is unavailable.");
  if (!input || !input.length) throw new Error("Uploaded file is empty.");

  const dir = await mkdtemp(join(tmpdir(), "audio-convert-"));
  const inputPath = join(dir, "uploaded-media");

  try {
    await writeFile(inputPath, input);

    return await new Promise((resolve, reject) => {
      const ffmpeg = spawn(ffmpegPath, [
        "-hide_banner",
        "-loglevel", "error",
        "-y",
        "-i", inputPath,
        "-map", "0:a:0",
        "-vn",
        "-ac", "2",
        "-ar", "44100",
        "-c:a", "libmp3lame",
        "-b:a", "192k",
        "-f", "mp3",
        "pipe:1"
      ]);

      const chunks = [];
      let errors = "";

      ffmpeg.stdout.on("data", chunk => chunks.push(chunk));
      ffmpeg.stderr.on("data", chunk => errors += chunk.toString());
      ffmpeg.on("error", reject);

      ffmpeg.on("close", code => {
        if (code !== 0) {
          reject(new Error("Audio conversion failed: " + errors.slice(-1500)));
          return;
        }

        const output = Buffer.concat(chunks);
        if (!output.length) {
          reject(new Error("FFmpeg produced an empty MP3."));
          return;
        }
        resolve(output);
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

app.all("/api/speko/*", express.raw({ type: "*/*", limit: "25mb" }), async (req, res) => {
  const target = SPEKO_BASE + req.originalUrl.replace(/^\/api\/speko/, "");
  const headers = {
    "content-type": req.headers["content-type"] || "application/json"
  };

  for (const name of ["x-speko-intent", "x-speko-constraints", "x-speko-stt-options"]) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }

  if (KEY) headers.authorization = `Bearer ${KEY}`;

  try {
    let body = req.body;

    if (req.method === "POST" && req.path === "/api/speko/transcribe") {
      body = await convertToMp3(body);
      headers["content-type"] = "audio/mpeg";
      console.log("Audio converted to MP3:", body.length, "bytes");
    }

    const r = await fetch(target, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : body
    });

    r.headers.forEach((v, k) => {
      if (!["content-encoding", "transfer-encoding", "connection"].includes(k.toLowerCase())) {
        res.setHeader(k, v);
      }
    });

    res.status(r.status).send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    console.error(e);
    res.status(502).json({
      error: "proxy or audio conversion failed",
      detail: String(e.message || e)
    });
  }
});

app.use(express.static("public"));
app.listen(PORT, () => console.log("listening on " + PORT));
