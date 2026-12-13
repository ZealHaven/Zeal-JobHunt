// Markdown → PDF via headless Chrome/Chromium — keeps the app npm-free.
// Fallback: callers should catch failures and keep the Markdown file.
// Renders are serialized through a bounded pool so a burst of requests never
// spawns unbounded Chromes. Each job still gets an isolated temp profile.

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mdToHtml } from './md.js';

export let chromePath = null;
{
  const fs = await import('node:fs');
  const named = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
  chromePath = candidates.find((c) => c && fs.existsSync(c));
  if (!chromePath) {
    outer: for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      for (const name of named) {
        const p = path.join(dir, name);
        if (fs.existsSync(p)) {
          chromePath = p;
          break outer;
        }
      }
    }
  }
}

function envInt(name, fallback, min) {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

const CONCURRENCY = envInt('PDF_CONCURRENCY', 2, 1);
const PDF_TIMEOUT_MS = envInt('PDF_TIMEOUT_MS', 60_000, 1);

// ---- bounded worker pool ---------------------------------------------------
let active = 0;
const queue = [];
const drainWaiters = new Set();

function notifyDrain() {
  if (active !== 0 || queue.length !== 0 || !drainWaiters.size) return;
  for (const resolve of drainWaiters) resolve();
  drainWaiters.clear();
}

function pump() {
  while (active < CONCURRENCY && queue.length) {
    const job = queue.shift();
    active += 1;
    Promise.resolve()
      .then(job.run)
      .then(job.resolve, job.reject)
      .finally(() => {
        active -= 1;
        pump();
        notifyDrain();
      });
  }
  notifyDrain();
}

function enqueue(run) {
  return new Promise((resolve, reject) => {
    queue.push({ run, resolve, reject });
    pump();
  });
}

/** Live pool state: running jobs, waiting jobs, and the concurrency limit. */
export function pdfPoolStats() {
  return { active, queued: queue.length, concurrency: CONCURRENCY };
}

/** Resolve once all queued and in-flight jobs finish. Never kills a job. */
export function closePdfPool() {
  return new Promise((resolve) => {
    if (active === 0 && queue.length === 0) resolve();
    else drainWaiters.add(resolve);
  });
}

const PAGE_CSS = `@page { size: A4; margin: 16mm 15mm; }
body {
  font-family: "Inter", "Segoe UI", system-ui, -apple-system, sans-serif;
  font-size: 10.5pt; line-height: 1.5; color: #14181f; margin: 0;
}
h1 { font-size: 21pt; margin: 0 0 4pt; letter-spacing: -0.01em; }
h2 { font-size: 12.5pt; margin: 14pt 0 5pt; color: #1f4fd8;
     border-bottom: 1px solid #d7dce4; padding-bottom: 3pt; break-after: avoid; }
h3 { font-size: 11pt; margin: 9pt 0 3pt; break-after: avoid; }
h4, h5, h6 { font-size: 10.5pt; margin: 8pt 0 3pt; break-after: avoid; }
p { margin: 0 0 6pt; }
ul, ol { margin: 0 0 6pt; padding-left: 16pt; }
li { margin: 1.5pt 0; break-inside: avoid; }
a { color: #1f4fd8; text-decoration: none; }
code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 9.5pt;
       background: #f1f3f7; padding: 0 3px; border-radius: 3px; }
hr { border: none; border-top: 1px solid #d7dce4; margin: 10pt 0; }
blockquote { margin: 6pt 0; padding-left: 10pt; border-left: 2px solid #d7dce4; color: #4a5464; }`;

// Errors must never echo user paths, HTML/Markdown content, or Chrome stderr.
// Only a numeric/uppercase errno-style code is safe to surface.
function errnoOf(err) {
  const code = err && err.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'unknown';
}

/** Render an HTML string to a PDF file at outPath. Throws on any failure. */
export function htmlToPdf(html, outPath) {
  return enqueue(async () => {
    if (!chromePath) {
      throw new Error('No Chrome/Chromium found — install one or set CHROME_PATH');
    }
    let workDir;
    try {
      workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'jobhunt-chrome-'));
    } catch (err) {
      throw new Error(`Failed to create PDF workspace (${errnoOf(err)})`);
    }
    const htmlPath = path.join(workDir, 'doc.html');
    const profileDir = path.join(workDir, 'profile');
    try {
      try {
        await fsp.writeFile(htmlPath, html, 'utf8');
      } catch (err) {
        throw new Error(`Failed to prepare PDF input (${errnoOf(err)})`);
      }
      await new Promise((resolve, reject) => {
        const child = spawn(
          chromePath,
          [
            '--headless=new',
            '--disable-gpu',
            '--no-sandbox',
            '--no-first-run',
            '--disable-extensions',
            '--no-pdf-header-footer',
            `--user-data-dir=${profileDir}`,
            `--print-to-pdf=${outPath}`,
            `file://${htmlPath}`,
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] }
        );
        // Drain stderr so Chrome never blocks; discard it (it embeds paths).
        child.stderr.resume();
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`PDF export timed out after ${PDF_TIMEOUT_MS / 1000}s`));
        }, PDF_TIMEOUT_MS);
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(new Error(`Failed to start Chrome (${errnoOf(e)})`));
        });
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else if (signal) reject(new Error(`Chrome terminated by signal ${signal}`));
          else reject(new Error(`Chrome exited with code ${code}`));
        });
      });
      let st;
      try {
        st = await fsp.stat(outPath);
      } catch (err) {
        throw new Error(`Failed to verify PDF output (${errnoOf(err)})`);
      }
      if (!st.size) throw new Error('Chrome produced an empty PDF');
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/** Convert generated Markdown to a styled A4 PDF at outPath. Throws on failure. */
export async function mdToPdf(markdown, outPath) {
  let html;
  try {
    html = `<!doctype html>
<html><head><meta charset="utf-8"/><title>Document</title><style>${PAGE_CSS}</style></head>
<body>${mdToHtml(markdown)}</body></html>`;
  } catch {
    throw new Error('Failed to render Markdown to HTML');
  }
  return htmlToPdf(html, outPath);
}
