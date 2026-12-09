# Real iPasen response shapes (anonymised)

Captured on 2026-12-09 from one real guardian account (2 children, 2 enrollments each) with
read-only GET requests, then anonymised: every name, text, id and date was replaced. Field names,
nesting, booleans, nulls, value formats and enum codes (`type`, `typetext`, `category`, `@class`, …)
are kept as the API returned them. Each file is `{ params, body }` for one endpoint; `body` is the
raw envelope (`success`, `data`, `errors`, `meta`).

What these responses showed:
- `generales/info-session` lists one `sons[]` entry per enrollment (a child at two centres appears twice);
  `generales/home` lists each child once with `enrollment[]` holding every centre.
- Activity grade: `activity.note` holds the overall grade (numeric like `7,5` or text like `Bien`), or the text
  `Sin Calificar` when the activity is not graded yet (the anonymiser replaced those texts);
  `diary_score[].note` was always empty. Criteria grades are in `activity.note_array[].note`.
- Absences: `items[].type` is `J` (justified), `I` (unjustified) or `R` (late arrival), with `typetext`.
  `motive` / `codejustification` do not tell justified from unjustified.
- Message attachments: `attachments[].url` points to `mensajeria/descarga-adj-men?code=…` and needs the
  bearer token (401 without it). `type` is the file extension (jpg, png, pdf, docx).
- `get-conversaciones` copies can have `enrollment: null`. Its `pages` field echoes the requested page
  number (page 3 answers `pages: 3`), so it is not a total: page until a page comes back empty.
- `get-agenda` takes ISO dates (`yyyy-mm-dd`); events carry `enrollment` and `category` (e.g. `Festivo`).
- This account logged in without a 2FA challenge.
