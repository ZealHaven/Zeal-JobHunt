#!/usr/bin/env node
// Plan 3 Phase C gate — bounded headless-Chrome worker pool in lib/pdf.js.
// Zero dependencies; self-contained: node scripts/pdf-gate.mjs
process.env.PDF_CONCURRENCY = '2';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const { mdToPdf, pdfPoolStats, closePdfPool, chromePath } = await import('../lib/pdf.js');

let total = 0;
function check(cond, msg) {
  total += 1;
  assert.ok(cond, msg);
}

async function main() {
  if (!chromePath) {
    console.log('SKIP: no Chrome/Chromium detected — install one or set CHROME_PATH; pdf gate not run');
    return;
  }

  await fsp.mkdir('/tmp/opencode', { recursive: true });
  const dir = await fsp.mkdtemp(path.join('/tmp/opencode', 'pdf-gate-'));
  try {
    const N = 5;
    const outputs = Array.from({ length: N }, (_, i) => path.join(dir, `doc-${i}.pdf`));

    // Sample immediately (queued jobs exist before the first await) and while
    // Chrome is running to prove the active count is capped by concurrency.
    let maxActive = 0;
    let sawQueued = false;
    const sample = () => {
      const s = pdfPoolStats();
      maxActive = Math.max(maxActive, s.active);
      if (s.queued > 0) sawQueued = true;
    };

    const jobs = outputs.map((out, i) =>
      mdToPdf(`# Gate document ${i}\n\nParagraph ${i} with **bold** and [a link](https://example.com).\n\n- one\n- two\n`, out)
    );
    sample();
    const timer = setInterval(sample, 5);
    let rendered;
    try {
      rendered = await Promise.allSettled(jobs);
    } finally {
      clearInterval(timer);
    }

    for (let i = 0; i < N; i += 1) {
      check(rendered[i].status === 'fulfilled', `render ${i} succeeded${rendered[i].status === 'rejected' ? `: ${rendered[i].reason?.message}` : ''}`);
    }

    const stats = pdfPoolStats();
    check(stats.concurrency === 2, `concurrency is 2 (got ${stats.concurrency})`);
    check(maxActive <= 2, `active never exceeded 2 (peak ${maxActive})`);
    check(maxActive > 0, `observed active renders (peak ${maxActive})`);
    check(sawQueued, 'observed a non-empty queue');

    for (const out of outputs) {
      const name = path.basename(out);
      let buf;
      try { buf = await fsp.readFile(out); } catch { buf = Buffer.alloc(0); }
      check(buf.length > 0, `${name} exists and is non-empty`);
      check(buf.subarray(0, 4).toString('latin1') === '%PDF', `${name} starts with %PDF`);
    }

    await closePdfPool();
    const after = pdfPoolStats();
    check(after.active === 0, `closePdfPool drained active jobs (${after.active})`);
    check(after.queued === 0, `closePdfPool drained queue (${after.queued})`);

    console.log(`${total}/${total} checks passed`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(`pdf-gate FAILED (${total} checks attempted): ${err?.message || err}`);
  process.exitCode = 1;
});
