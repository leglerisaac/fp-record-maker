const path = require("path");
const os = require("os");
const fs = require("fs/promises");
const express = require("express");
const multer = require("multer");
const { Worker } = require("worker_threads");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const jobs = new Map();

const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

app.post("/api/job", (req, res) => {
  const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  jobs.set(jobId, { progress: 0, clients: new Set() });
  return res.json({ jobId });
});

app.get("/api/progress/:jobId", (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);
  if (!job) return res.status(404).end();

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const send = (event, data) => res.write(`event: ${event}\ndata: ${data}\n\n`);
  send("progress", job.progress);
  if (job.stage) send("stage", job.stage);
  if (Number.isFinite(job.eta)) send("eta", job.eta);

  job.clients.add(send);

  req.on("close", () => {
    job.clients.delete(send);
  });
});

function registerWorkerHandlers({ worker, res, fileA, fileB, jobId }) {
  const job = jobId ? jobs.get(jobId) : null;
  const updateProgress = (pct) => {
    if (!job) return;
    job.progress = pct;
    for (const send of job.clients) send("progress", pct);
  };
  const updateStage = (stage) => {
    if (!job) return;
    job.stage = stage;
    for (const send of job.clients) send("stage", stage);
  };
  const updateEta = (eta) => {
    if (!job) return;
    job.eta = eta;
    for (const send of job.clients) send("eta", eta);
  };

  let responded = false;

  worker.on("message", (msg) => {
    if (msg.type === "progress") updateProgress(msg.value);
    if (msg.type === "stage") updateStage(msg.value);
    if (msg.type === "eta") updateEta(msg.value);

    if (msg.type === "result" && !responded) {
      responded = true;
      const buffer = Buffer.from(msg.buffer);
      const safeName = (name) => name.replace(/[\\/:%*?"<>|]/g, "").trim();
      const nameA = safeName(path.parse(fileA.originalname).name || "record");
      const nameB = fileB ? safeName(path.parse(fileB.originalname).name || "side-b") : "";
      const outName = fileB ? `${nameA} - ${nameB}` : nameA;

      res.setHeader("Content-Type", "application/sla");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${outName}.stl"`
      );
      res.setHeader("X-Output-Name", outName);
      res.setHeader("X-Scale-Factor", msg.scale.toFixed(4));
      res.setHeader("X-Transpose-Semites", msg.transpose.toString());
      res.setHeader("X-Gap-Seconds", msg.gap.toFixed(3));
      if (msg.totalNotes != null) res.setHeader("X-Total-Notes", msg.totalNotes.toString());
      if (msg.outOfRangePct != null) res.setHeader("X-Out-Of-Range", msg.outOfRangePct.toString());
      if (msg.sourceDuration != null) res.setHeader("X-Source-Duration", msg.sourceDuration.toString());

      updateProgress(100);
      res.send(buffer);
      if (jobId) jobs.delete(jobId);
      worker.terminate();
    }

    if (msg.type === "error" && !responded) {
      responded = true;
      res.status(500).json({ error: msg.error || "Failed to convert." });
      if (jobId) jobs.delete(jobId);
      worker.terminate();
    }
  });

  worker.on("error", (err) => {
    console.error(err);
    if (!responded) {
      responded = true;
      res.status(500).json({ error: "Worker failed to convert." });
      if (jobId) jobs.delete(jobId);
    }
  });
}

async function findFirstFile(dir, exts) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findFirstFile(full, exts);
      if (found) return found;
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (exts.includes(ext)) return full;
    }
  }
  return null;
}

async function runAudiveris(pdfPath, outDir) {
  const cmd = process.env.AUDIVERIS_CMD || "audiveris";
  const args = ["-batch", "-export", "-output", outDir, pdfPath];
  await execFileAsync(cmd, args, { timeout: 10 * 60 * 1000 });
}

async function runMusicXmlToMidi(xmlPath, midiPath) {
  const python = process.env.PYTHON_BIN || "python3";
  const script = path.join(__dirname, "scripts", "musicxml_to_midi.py");
  await execFileAsync(python, [script, xmlPath, midiPath], { timeout: 5 * 60 * 1000 });
}

app.post("/api/convert", upload.fields([{ name: "midi", maxCount: 1 }, { name: "midiB", maxCount: 1 }]), (req, res) => {
  const fileA = req.files?.midi?.[0];
  const fileB = req.files?.midiB?.[0];
  if (!fileA) {
    return res.status(400).json({ error: "No MIDI file uploaded." });
  }

  const jobId = req.body.jobId;

  const worker = new Worker(path.join(__dirname, "worker.js"), {
    workerData: {
      midiBufferA: fileA.buffer,
      midiBufferB: fileB ? fileB.buffer : null,
      labelA: path.parse(fileA.originalname).name,
      labelB: fileB ? path.parse(fileB.originalname).name : null
    }
  });

  registerWorkerHandlers({ worker, res, fileA, fileB, jobId });
});

app.post("/api/convert-pdf", upload.single("pdf"), async (req, res) => {
  const fileA = req.file;
  if (!fileA) {
    return res.status(400).json({ error: "No PDF file uploaded." });
  }
  const jobId = req.body.jobId;
  const job = jobId ? jobs.get(jobId) : null;
  const updateStage = (stage, pct) => {
    if (!job) return;
    if (stage) job.stage = stage;
    if (Number.isFinite(pct)) job.progress = pct;
    for (const send of job.clients) {
      if (stage) send("stage", stage);
      if (Number.isFinite(pct)) send("progress", pct);
    }
  };

  const safeName = (name) => name.replace(/[\\/:%*?"<>|]/g, "").trim();
  const baseName = safeName(path.parse(fileA.originalname).name || "sheet");

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "fp-omr-"));
  const pdfPath = path.join(tempRoot, `${baseName}.pdf`);
  const omrOut = path.join(tempRoot, "omr");
  const midiPath = path.join(tempRoot, `${baseName}.midi`);

  try {
    await fs.writeFile(pdfPath, fileA.buffer);
    await fs.mkdir(omrOut, { recursive: true });

    updateStage("parse", 5);
    await runAudiveris(pdfPath, omrOut);
    updateStage("map", 35);

    const xmlPath = await findFirstFile(omrOut, [".mxl", ".musicxml", ".xml"]);
    if (!xmlPath) {
      throw new Error("Audiveris did not output a MusicXML file.");
    }

    await runMusicXmlToMidi(xmlPath, midiPath);
    updateStage("build", 55);

    const midiBuffer = await fs.readFile(midiPath);
    const worker = new Worker(path.join(__dirname, "worker.js"), {
      workerData: {
        midiBufferA: midiBuffer,
        midiBufferB: null,
        labelA: baseName,
        labelB: null
      }
    });

    registerWorkerHandlers({ worker, res, fileA: { originalname: `${baseName}.midi` }, fileB: null, jobId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Failed to convert PDF." });
    if (jobId) jobs.delete(jobId);
  } finally {
    try {
      await fs.rm(tempRoot, { recursive: true, force: true });
    } catch (err) {
      console.error("Failed to clean temp folder", err);
    }
  }
});

app.post("/api/convert-audio", upload.single("audio"), (req, res) => {
  const fileA = req.file;
  if (!fileA) {
    return res.status(400).json({ error: "No audio file uploaded." });
  }
  const jobId = req.body.jobId;
  const mode = req.body.mode === "poly" ? "poly" : "mono";
  const startSeconds = Math.max(0, Number(req.body.startSeconds || 0));
  const durationSeconds = Math.max(6, Math.min(60, Number(req.body.durationSeconds || 36)));

  const worker = new Worker(path.join(__dirname, "audio_worker.js"), {
    workerData: {
      audioBuffer: fileA.buffer,
      labelA: path.parse(fileA.originalname).name,
      mode,
      startSeconds,
      durationSeconds
    }
  });

  registerWorkerHandlers({ worker, res, fileA, fileB: null, jobId });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
