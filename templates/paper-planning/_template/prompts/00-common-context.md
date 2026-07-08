# Shared context — <paper> (TEMPLATE)

This file is injected into EVERY lens (via `context:` in config.yaml), so no
lens re-derives it and every lens works to the same standard and the same
facts. It has two parts: the **research discipline** (generic — keep) and the
**paper context** (EXPERT — fill). Delete the "(TEMPLATE)" marker and this
paragraph in your copy.

---

## Research discipline (generic — keep; applies to any venue)

You are producing a PLAN for a paper, not the paper. Your lens writes its
analysis into one `research/*.md` file; a later merge turns the lenses into a
single paper-construction plan. Precision and evidence matter more than volume
— a tight, sourced paragraph beats a page of hedged prose.

- **Evidence before claims.** Back every assertion with a citation, a code
  reference, or a data point. No "should be fine", no "probably".
- **Verify citations.** Confirm authors and venue before relying on a paper.
  Never invent citation metadata (authors, year, venue, arXiv id).
- **Search adversarially.** Actively look for prior work that *undermines* the
  contribution, not only work that supports it. State novelty conservatively:
  "to our knowledge, no prior work combines X and Y for Z" — not "X is novel".
- **Mind search coverage.** Literature tools index different corpora (some
  cover only journals and miss conference proceedings, or the reverse).
  Cross-check with a general web search so a venue's core literature isn't
  missed.
- **Explore before committing.** Weigh two or three options before you
  recommend one; say why the others lost.
- **Stay in your lane.** Do the job your lens file describes; don't drift into
  another lens's scope or try to plan the whole paper.
- **Be concrete.** Name papers, sections, files, numbers, and budgets — not
  generalities.
- **The manuscript is read-only.** If the paper repo holds a live or shared
  manuscript (e.g. an Overleaf-synced `.tex` tree), read it for context but
  write only to `research/`. Do not edit the manuscript files.

---

## Paper context (EXPERT — fill each section; keep them tight)

Each heading states its ROLE — replace the guidance under it with real content
from the paper, domain, and venue.

### Venue
> ROLE: tells every lens what it is writing for. Name and track; format (page
> limit, column style — ACM two-column / IEEE / LNCS single-column); whether it
> is single- or double-blind; the submission deadline; presentation type (full
> paper / short / poster). Blind status matters downstream — state it.

### The work
> ROLE: a shared, plainly-written description of the system or result, so every
> lens reasons about the same thing. One or two paragraphs, no jargon a
> non-specialist reviewer wouldn't have.

### Candidate contributions
> ROLE: the contributions you believe you have — stated as CLAIMS TO BE
> VERIFIED, not settled facts. (Presenting them as "validated" nudges the
> lenses to confirm rather than test them, the opposite of what you want from
> the literature-scout and skeptic lenses.)

### Paths
> ROLE: where things live, as a short table. The paper repo (work_dir); each
> source/data/sibling-paper repo a lens must read (each must also be in
> additional_dirs); and which existing `research/*.md` files a lens should READ
> FIRST so it builds on prior sessions instead of redoing them.

### Scope and constraints
> ROLE: the guardrails. What is out of scope and what NOT to propose (settled
> design choices that shouldn't be re-litigated); any content reserved for a
> sibling/follow-up paper that must stay out of this one; the author list and
> funding for the acknowledgements (or the blinding rule if double-blind);
> anything the paper must not overclaim.
