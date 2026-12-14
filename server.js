import express from "express";
import cors from "cors";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ffmpegPath from "ffmpeg-static";

const app = express();
const PORT = process.env.PORT || 3000;
const SPEKO_BASE = (process.env.SPEKO_BASE || "https://api.speko.dev/v1").replace(/^https?:\/\/router\.speko\.dev(?:\/v1)?\/?$/i, "https://api.speko.dev/v1").replace(/\/+$/, "");
const KEY = process.env.SPEKO_API_KEY || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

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

const GEMINI_VOICES = new Set([
  "Achernar", "Achird", "Algenib", "Algieba", "Alnilam",
  "Aoede", "Autonoe", "Callirrhoe", "Charon", "Despina",
  "Enceladus", "Erinome", "Fenrir", "Gacrux", "Iapetus",
  "Kore", "Laomedeia", "Leda", "Orus", "Puck",
  "Pulcherrima", "Rasalgethi", "Sadachbia", "Sadaltager",
  "Schedar", "Sulafat", "Umbriel", "Vindemiatrix",
  "Zephyr", "Zubenelgenubi"
]);

app.post("/api/gemini/tts", express.json({ limit: "1mb" }), async (req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(503).json({ error: "GEMINI_API_KEY is not configured on Render." });
  }

  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  const voice = GEMINI_VOICES.has(req.body?.voice) ? req.body.voice : "Puck";

  if (!text) {
    return res.status(400).json({ error: "Text is required." });
  }

  if (text.length > 30000) {
    return res.status(400).json({ error: "Text is too long for one request." });
  }

  try {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY
        },
        body: JSON.stringify({
          model: "gemini-3.8-flash-tts",
          input: [{
            type: "user_input",
            content: [{
              type: "text",
              text: text
            }]
          }],
          response_format: { type: "audio" },
          generation_config: {
            speech_config: [{ voice: voice }]
          }
        })
      }
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({
        error: "Gemini TTS request failed.",
        detail: result.error?.message || JSON.stringify(result).slice(0, 1200)
      });
    }

    const audioBlock = [...(result.steps || [])]
      .reverse()
      .filter(step => step.type === "model_output")
      .flatMap(step => step.content || [])
      .find(part => part.type === "audio" && part.data);

    const audioBase64 = result.output_audio?.data || audioBlock?.data;

    if (!audioBase64) {
      return res.status(502).json({
        error: "Gemini returned no audio.",
        detail: JSON.stringify(result).slice(0, 1200)
      });
    }

    res.set("Content-Type", "audio/wav");
    res.set("Cache-Control", "no-store");
    return res.send(Buffer.from(audioBase64, "base64"));

  } catch (error) {
    console.error("Gemini TTS error:", error);
    return res.status(502).json({
      error: "Gemini TTS connection failed.",
      detail: String(error.message || error)
    });
  }
});


function parseDurationMs(value) {
  if (!value) return 0;
  const s = String(value);
  const m = s.match(/^([\d.]+)s$/);
  if (m) return Math.round(parseFloat(m[1]) * 1000);
  const n = parseFloat(s);
  return isNaN(n) ? 0 : Math.round(n * 1000);
}

app.post("/api/gemini/transcribe", express.raw({ type: "*/*", limit: "100mb" }), async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(500).json({ error: "GEMINI_API_KEY is not configured" });
    }
    if (!req.body || !req.body.length) {
      return res.status(400).json({ error: "No audio data received" });
    }
    const mp3Result = await convertToMp3(req.body);
    let mp3Buffer;
    if (Buffer.isBuffer(mp3Result)) {
      mp3Buffer = mp3Result;
    } else {
      mp3Buffer = await readFile(mp3Result);
      unlink(mp3Result).catch(() => {});
    }
    const base64Audio = mp3Buffer.toString("base64");

    const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent";
    const body = {
      contents: [{ parts: [{ inlineData: { mimeType: "audio/mp3", data: base64Audio } }] }],
      generationConfig: { audioTranscriptionConfig: { wordTimestamp: true } }
    };

    const geminiRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify(body)
    });
    const geminiData = await geminiRes.json();
    if (!geminiRes.ok) {
      return res.status(geminiRes.status).json({
        error: (geminiData.error && geminiData.error.message) || "Gemini transcription failed",
        details: geminiData
      });
    }

    let text = "";
    let words = [];
    for (const candidate of (geminiData.candidates || [])) {
      for (const part of ((candidate.content && candidate.content.parts) || [])) {
        if (part.text) text += part.text;
        const tr = part.audioTranscription;
        if (tr && Array.isArray(tr.words)) {
          for (const w of tr.words) {
            words.push({
              word: w.word || "",
              start: parseDurationMs(w.startOffset),
              end: parseDurationMs(w.endOffset)
            });
          }
        }
      }
    }
    res.json({ provider: "gemini", text: text.trim(), words });
  } catch (err) {
    res.status(500).json({ error: err.message || "Gemini transcription error" });
  }
});


app.post("/api/gemini/voice-clone", express.json({ limit: "30mb" }), async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(503).json({ error: "GEMINI_API_KEY is not configured on Render." });
    }
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    const referenceAudio = req.body?.referenceAudio;
    const voiceName = String(req.body?.voiceName || "clone").slice(0, 20);

    if (!text) return res.status(400).json({ error: "Text is required." });
    if (text.length > 30000) return res.status(400).json({ error: "Text is too long for one request." });

    let clonedVoiceName = null;
    let cloneMessage = null;

    // --- try real Gemini voice replication (paid tier only) ---
    if (referenceAudio) {
      try {
        const sampleBuffer = Buffer.from(referenceAudio, "base64");
        const mp3Buffer = await convertToMp3(sampleBuffer);
        const b64Mp3 = mp3Buffer.toString("base64");

        const createRes = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/voices",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": GEMINI_API_KEY
            },
            body: JSON.stringify({
              displayName: voiceName.replace(/[^a-zA-Z0-9 _-]/g, "") || "clone",
              audioSample: { data: b64Mp3, mimeType: "audio/mp3" },
              voiceType: "REPLICATED"
            })
          }
        );
        const createData = await createRes.json().catch(() => ({}));
        if (createRes.ok && createData.name) {
          clonedVoiceName = createData.name;
        } else {
          cloneMessage = (createData.error && createData.error.message) ||
            "Voice replication is not available on your current Gemini tier.";
        }
      } catch (e) {
        cloneMessage = "Clone attempt failed: " + String(e.message || e);
      }
    }

    // --- generate TTS (cloned voice if available, else default Puck) ---
    const voiceUsed = clonedVoiceName || "Puck";
    const ttsRes = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY
        },
        body: JSON.stringify({
          model: "gemini-3.8-flash-tts",
          input: [{ type: "user_input", content: [{ type: "text", text }] }],
          response_format: { type: "audio" },
          generation_config: { speech_config: [{ voice: voiceUsed }] }
        })
      }
    );
    const ttsData = await ttsRes.json().catch(() => ({}));
    if (!ttsRes.ok) {
      return res.status(ttsRes.status).json({
        error: "Gemini TTS failed.",
        detail: ttsData.error?.message || JSON.stringify(ttsData).slice(0, 1200)
      });
    }

    const audioBlock = [...(ttsData.steps || [])]
      .reverse()
      .filter(s => s.type === "model_output")
      .flatMap(s => s.content || [])
      .find(p => p.type === "audio" && p.data);
    const audioBase64 = ttsData.output_audio?.data || audioBlock?.data;

    if (!audioBase64) {
      return res.status(502).json({
        error: "Gemini returned no audio.",
        detail: JSON.stringify(ttsData).slice(0, 1200)
      });
    }

    return res.json({
      audio: audioBase64,
      cloned: !!clonedVoiceName,
      voiceName: voiceUsed,
      message: clonedVoiceName
        ? ("Cloned voice '" + voiceName + "' applied.")
        : (cloneMessage || "Cloning requires a paid Gemini tier. Used default voice (Puck).")
    });
  } catch (err) {
    console.error("Gemini voice-clone error:", err);
    return res.status(502).json({ error: String(err.message || err) });
  }
});

app.all("/api/speko/*", express.raw({ type: "*/*", limit: "100mb" }), async (req, res) => {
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
