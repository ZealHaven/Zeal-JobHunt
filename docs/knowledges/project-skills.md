# Project skills (agent tooling)

Skills used by coding agents in this repository are declared, not vendored. The committed manifest is the dependency; the skill content is materialized on demand and stays out of git.

`.opencode/skills.json`:

```jsonc
{
  "skills": {
    "humanizer": {
      "source": "https://github.com/ZealHaven/Zeal-Skills.git",
      "path": "humanizer",
      "ref": "main"
    }
  }
}
```

```sh
npm run skills             # or: node scripts/skills.mjs — sync all declared skills
node scripts/skills.mjs --force   # re-fetch every source
node scripts/skills.mjs --check   # fail when a declared skill is missing (CI/preflight)
node scripts/skills.mjs --list    # show declared skills and their sources
```

Sources can be a git URL (HTTPS or SSH), a local directory (`~/src/...`, convenient while editing a skill) or a single remote `SKILL.md` URL. Fetched content lands in `.opencode/skills/`, which is git-ignored. The app does not need the skills to run; they only affect agent behavior in this repo. CI installs the declared skills, so keep their sources publicly reachable without credentials.

Skills shared by every project belong in `~/.agents/skills` instead. This manifest is for skills that this project specifically asked for.
