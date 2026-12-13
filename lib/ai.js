// Server-side AI generation (Plan 4).
//
// Execution goes through the OpenCode harness (lib/opencode-runner.js) with the
// account's own provider profile. Prompts never leave this module in logs;
// provider errors are sanitized by the runner.
import { reserveGeneration, refundGeneration, recordUsage, QuotaError, AccessError } from './quota.js';
import { runOpencode } from './opencode-runner.js';
import { AiProviderError, AiConfigError } from './ai-errors.js';

export { QuotaError, AccessError, AiProviderError, AiConfigError };

const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 240_000);
const AI_MAX_CONCURRENT = Math.max(1, Number(process.env.AI_MAX_CONCURRENT || 2));
const AI_ACCOUNT_CONCURRENCY = Math.max(1, Number(process.env.AI_ACCOUNT_CONCURRENCY || 2));

// ---- concurrency: account first, then the global provider cap --------------
function createQueue(limit) {
  let active = 0;
  const waiting = [];
  return {
    get idle() { return active === 0 && waiting.length === 0; },
    run(fn) {
      return new Promise((resolve, reject) => {
        const start = () => {
          active++;
          fn()
            .then(resolve, reject)
            .finally(() => {
              active--;
              const next = waiting.shift();
              if (next) next();
            });
        };
        if (active < limit) start();
        else waiting.push(start);
      });
    },
  };
}

const globalQueue = createQueue(AI_MAX_CONCURRENT);
const accountQueues = new Map();

function accountQueue(key) {
  const k = String(key || 'anonymous');
  let q = accountQueues.get(k);
  if (!q) {
    q = createQueue(AI_ACCOUNT_CONCURRENCY);
    accountQueues.set(k, q);
    if (accountQueues.size > 500) {
      const first = accountQueues.keys().next().value;
      if (first && first !== k) accountQueues.delete(first);
    }
  }
  return q;
}

/**
 * Run fn with per-account fairness and the global cap. Account slots are
 * acquired first; a request never holds a global slot while waiting for an
 * account slot, so there is no lock cycle.
 */
export function withSlot(key, fn) {
  if (typeof key === 'function') return globalQueue.run(key);
  const q = accountQueue(key);
  return q.run(() => globalQueue.run(fn));
}

// ---- prompts ---------------------------------------------------------------
function jobBlock(v = {}) {
  return `ROLE: ${v.title || 'n/a'}
COMPANY: ${v.company || 'n/a'}
LOCATION: ${v.location || 'n/a'}
SALARY: ${v.salary || 'not stated'}
TAGS: ${(v.tags || []).join(', ') || 'n/a'}

JOB POSTING:
${(v.description || 'No description provided.').slice(0, 6000)}`;
}

export function cvPrompt(masterCv, vacancy, extraNotes = '') {
  return `You are an expert resume writer. Tailor the candidate's master CV to the specific job below.

RULES:
- Output ONLY the tailored CV in clean Markdown. No preamble, no commentary, no code fences.
- Stay strictly truthful to the master CV: never invent employers, titles, dates, degrees or metrics.
- Reorder and reword so the most relevant skills, experience and achievements come first.
- Mirror the job posting's keywords and terminology where honest.
- Open with a 3-line "Summary" tuned to this exact role.
- Keep it to roughly 2 pages of Markdown. Use # for the name, ## for sections, ### for roles.

MASTER CV:
${masterCv}

TARGET JOB:
${jobBlock(vacancy)}
${extraNotes ? `\nEXTRA INSTRUCTIONS:\n${String(extraNotes).slice(0, 1000)}` : ''}`;
}

export function coverLetterPrompt(masterCv, vacancy) {
  return `You are an expert career coach. Write a tailored cover letter for the job below.

RULES:
- Output ONLY the cover letter as plain text: no Markdown syntax, no code fences, no headings, no preamble, no commentary.
- 250-350 words, wrapped paragraphs separated by a blank line. Address the hiring team by role, not a fake name.
- Reference the company and role specifically; connect 2-3 of the candidate's real achievements to their stated requirements.
- Confident, warm, concrete tone. No clichés ("I am writing to apply..."), no placeholders, no flattery.
- End with a clear call to action and the candidate's contact line from the CV.
- Invent nothing that is not in the master CV.

CANDIDATE CV:
${String(masterCv).slice(0, 6000)}

TARGET JOB:
${jobBlock(vacancy)}`;
}

// ---- public API ------------------------------------------------------------
export async function generateDocument({ kind, masterCv, vacancy, notes = '', profile, model, personaId }) {
  if (!profile) throw new AiConfigError();
  const prompt =
    kind === 'cv' ? cvPrompt(masterCv, vacancy, notes) : coverLetterPrompt(masterCv, vacancy);

  let reserved = false;
  if (personaId) {
    await reserveGeneration(personaId);
    reserved = true;
  }
  try {
    const { content, usage } = await withSlot(profile.personaId || personaId, () =>
      runOpencode({ profile, model, prompt, timeoutMs: AI_TIMEOUT_MS })
    );
    // A provider can exit cleanly after an error event; an empty document is a
    // failure too, so it must not burn the daily slot.
    if (!content) throw new Error('Model returned no output — try again or switch model in Settings');
    if (personaId) {
      await recordUsage(personaId, (usage?.input || 0) + (usage?.output || 0)).catch(() => {});
    }
    return { content, model };
  } catch (e) {
    if (reserved) await refundGeneration(personaId).catch(() => {});
    throw e;
  }
}

/**
 * Chat streaming. opencode run emits text at step boundaries, so onChunk may
 * receive one block; the SSE contract is unchanged. The caller reserves quota
 * before opening the stream; this records token usage.
 */
export async function streamModel({ profile, model, prompt, onChunk }) {
  if (!profile) throw new AiConfigError();
  const { content, usage } = await withSlot(profile.personaId || 'anonymous', () =>
    runOpencode({ profile, model, prompt, timeoutMs: AI_TIMEOUT_MS, onChunk })
  );
  if (profile.personaId) {
    await recordUsage(profile.personaId, (usage?.input || 0) + (usage?.output || 0));
  }
  return content;
}

/** Non-streaming single prompt (kept for tests/back-compat). */
export async function runModel({ profile, model, prompt }) {
  if (!profile) throw new AiConfigError();
  const { content } = await withSlot(profile.personaId || 'anonymous', () =>
    runOpencode({ profile, model, prompt, timeoutMs: AI_TIMEOUT_MS })
  );
  return content;
}
