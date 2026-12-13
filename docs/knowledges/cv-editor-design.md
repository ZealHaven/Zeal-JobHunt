# CV tab — structured master-CV editor (design)

Mockup: `cv-menu-mockup.html` (open in a browser; dark/light both work).
Goal: replace the raw Markdown textarea with a LinkedIn-like, **more advanced** editor — while `data/master-cv.md` stays the file every existing consumer reads.

## 1. Timeline, recent first

- Vertical rail with year pills (2026 → 2015), current job = green dot, everything auto-sorted by start date descending. No manual reordering — the dates decide.
- One **company card** per employer: logo initials, name, location, span, tenure, title count.
- Inside a card, **roles nest newest-first** (LinkedIn groups promotions under one company; we make each title its own editable block with its own dates, bullets, skills, projects, notes).

## 2. Multiple titles per company

- Every card has **＋ Role** (add title at this company) and **＋ add title** inline.
- Promotion shown as a `Promoted` badge; Globex Health demonstrates Senior SWE → EM.
- Long histories (Umbrella Retail, 4 titles) collapse behind **▸ Show 2 earlier titles**.
- Overlap/consistency hints: `⚠ 2-mo overlap` badge when date ranges collide.

## 3. Skills & projects embedded in the job

- Each role block carries its own **SKILLS** chip row (＋ skill → shared pool, dedupes across roles) and **PROJECTS** rows (name · stack · description).
- A project row has a ★ toggle = "pin to Selected projects" for the exported CV.
- A read-only **Skills rollup** card aggregates chips across roles with `×N` role counts — edited only where embedded, so the CV always shows *where* a skill was used.

## 4. Notes on every component

- Any component — profile, company, role, bullet, skill-set, project, education — has a **✎ note** affordance (count badge when non-empty).
- Notes open in a right-hand **drawer**: breadcrumb path (`Globex Health › role › Engineering Manager`), dated entries (append-only, sorted oldest→newest so context accumulates), inline edit, delete, Ctrl+Enter compose.
- Policy banner: **notes never reach the exported CV/PDF** — they're passed to the generator as private context, so tailoring sharpens over time (promotion speed, verified numbers, framing constraints…).

## Views (toolbar)

| View | Purpose |
|---|---|
| **Edit** | timeline editor (default) |
| **Preview** | rendered Markdown — exactly what scoring + PDF consume |
| **Raw** | the generated `master-cv.md`, read-only |

**＋ Add** menu: Company · Role · Bullet · Skill · Project · Education · *Import from Markdown…* (one-time parse of the existing file).
**Save** → regenerates `data/master-cv.md` from the timeline; dirty-state pill (`● Unsaved changes`) + toast confirm.

## Data model (proposal)

```jsonc
{
  "profile": { "name": "", "contact": "", "targetRoles": [], "summary": "", "notes": [] },
  "companies": [{
    "id": "", "name": "", "location": "", "logo": "", "blurb": "", "notes": [],
    "roles": [{
      "id": "", "title": "", "start": "2022-09", "end": null,   // null = Present
      "badges": ["promoted"], "bullets": [{ "text": "", "notes": [] }],
      "skills": ["newman"],          // refs into a shared skill pool
      "projects": ["e2e-pipeline"],  // refs into a project store
      "notes": []
    }]
  }],
  "projects": [{ "id": "", "name": "", "stack": "", "desc": "", "link": "", "pinned": true, "notes": [] }],
  "skills":  [{ "id": "", "label": "", "category": "" }],
  "education": [], "languages": [], "notes": []   // every node: [{ "date": "2026-12-02", "text": "" }]
}
```

- New API: `GET/PUT /api/cv/structure`; `PUT` renders Markdown → writes `master-cv.md` (single source of truth for scoring/generation stays intact).
- Notes live only in the structure JSON, never in the rendered Markdown.

## UI conventions

Reuses existing tokens/components (`--card`, `--accent`, `.btn`, `.badge`, `.chip`≈ `.tag`): inline `contenteditable` fields validate on blur, hover reveals note affordances, sticky notes drawer (bottom-sheet under 980px), dirty-tracking pill, toast on save.
