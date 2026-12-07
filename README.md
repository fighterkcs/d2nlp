# SQL Analytics Agent

A domain-agnostic **Text-to-SQL agentic analytics app** (LangGraph + SQLite + Qwen on HuggingFace). People ask questions in plain English and get one of two kinds of answer:

- **a chart** (bar / line / pie / metric card / table) when a visual helps, or
- **formatted text** (a direct answer, bullets, a small table) when it doesn't.

They can also **upload their own files** (PDF, Word, text, images) and ask questions about them (RAG with FAISS, answers quality-checked with RAGAS metrics), **email** any result, and create **triggers** that re-run an analysis on a schedule, or when a condition is met, and email it **every time**.

## Using the app

- **Main input bar:** ask anything. Each question is routed automatically:
  - **📊 From your data:** a number, list, ranking or trend, as a chart or text. Performance results end with a short **💡 Suggestion**.
  - **📄 From your documents:** facts that are in the uploaded files, with sources and RAGAS scores.
  - **💡 Analysis & recommendations:** "how can I improve this?", "why are cancellations high?", "where should we put more budget?" The advisor runs several analyses (and reads relevant documents), then gives a bottom line, findings with numbers, prioritised recommendations and KPIs to track.

  Recent answers are remembered, so "this" in a follow-up refers to the previous answer, whichever source it came from.
- **📎 (left of the input):** upload files. They are indexed, then appear as chips above the input (✕ removes one).
- **Below the logo:** once documents exist, choose **📄 Answer from documents** or **📊 Answer from default data**. This is your preference for factual questions. Improvement or "why" questions always run the analysis, mentioning "the document" always searches the documents, and a document question with no match falls back to the database.
- **🔔 on the top right of each answer:** type anything. "mail this to …", "every Monday at 9am send this to …", "alert me when …", "show my triggers", **"call Charan and ask him if the doc is updated for the previous weeks"**, "call 9343xxxxxx and ask …", "save Charan's number as …", or a plain question.

## Examples

| You type | What happens |
|---|---|
| `Show the monthly revenue trend` | SQL → line chart + insight + suggestion |
| `How can I improve ROAS?` / `why are cancellations high?` | Advisor → 2–5 analyses → recommendations + chart |
| `Which city does customer cust_001 live in?` | SQL → formatted text answer |
| `mail this to name@example.com` | Emails the previous answer (insight, table, SQL, CSV attachment) |
| `mail cancellation rate by utm source to name@example.com` | Runs the question, shows it, and emails it |
| `every Monday at 9am mail revenue by campaign to name@example.com` | Creates a scheduled trigger |
| `alert me at name@example.com when completed revenue today is below 500` | Creates an alert. It checks hourly and emails only when the condition is true |
| `show my triggers` / `delete trigger trg_1a2b3c4d` | Manages triggers (the 🔔 panel also lists them, with ✕ to delete) |

## Agent graph (`backend/lib/sqlAgentGraph.js`)

```
START → route_intent ─┬─► discover_metadata → generate_sql → validate_guardrail → execute_sql → synthesize_response ─┬─► END
                      │                         ▲                │ blocked            │ SQL error                    └─► send_email → END
                      │                         └────────────────┴────────────────────┘  (≤ 3 retries, then fallback)
                      ├─► send_email        "mail this to …"
                      ├─► create_trigger    schedules and alerts (via discover_metadata)
                      └─► list_triggers / delete_trigger
```

- **route_intent:** works out whether the message is a query, query + mail, mail the previous answer, schedule, list or delete. The model's choice is then checked with deterministic rules: email addresses come from a regex, and wording like "every Monday" or "alert me" forces a schedule.
- **discover_metadata:** loads the metadata catalog (below).
- **generate_sql:** Qwen writes one SQLite `SELECT` plus a display choice (`metric | bar | line | pie | table | text`).
- **validate_guardrail:** allows a single `SELECT`/`WITH` only, blocks write/DDL/`PRAGMA` keywords, and caps results at 500 rows. The database is also opened read-only.
- **execute_sql:** runs the query. On error it loops back to `generate_sql` with the exact error (self-repair, up to 3 attempts).
- **synthesize_response:** checks the chart choice against the actual result and writes a Markdown answer.

## Router (`backend/lib/orchestrator.js`)

Picks **advice** when the question contains improvement, recommendation or diagnosis wording ("improve", "increase", "reduce", "why is", "what should we", "recommend", "strategy", "insights", "where are we losing", …). Picks **docs** when the question mentions the documents or a file name. Otherwise, with **Answer from documents** selected, a short Qwen call (helped by the best FAISS match) decides between docs and data; with **default data** selected, it's data.

## Advisor (`backend/lib/advisorGraph.js`)

```
START → plan_analysis → gather_evidence → synthesize → check_grounding ─┬─ grounded ─► finalize → END
                                               ▲                         └─ unsupported numbers (≤ 2 tries)
                                               └──────────────────────────┘
```

- **plan_analysis:** restates the goal, resolving "this" from the conversation. Plans 2–5 diagnostic analyses (headline metric, the key breakdown, trend, efficiency/quality metrics) and, when files are uploaded, up to 2 document searches.
- **gather_evidence:** runs every analysis in parallel through the same SQL engine (guardrail + self-repair) and searches FAISS.
- **synthesize:** bottom line, findings with numbers, 3–5 prioritised recommendations, and KPIs to track. Widely known practice is labelled "(general practice)".
- **check_grounding:** RAGAS faithfulness on the **factual** claims only (recommendations are not scored). If figures aren't backed by the analyses, the answer is rewritten.
- **finalize:** attaches a supporting chart, the list of analyses used, and the score. Scheduling an advice question from 🔔 emails the full recommendations every time it runs.

`ADVISOR_REASONING` (default `low`) caps Qwen3's thinking for the write-up. Without it, Qwen can spend 9,000+ tokens thinking and never answer.

## Documents / RAG (`backend/lib/rag/`)

```
upload → extract → chunk → embed → FAISS            question → condense → retrieve → generate → evaluate (RAGAS) ─┬─ pass ──────► answer + sources + scores
                                                                   ▲                                              ├─ refine ─┐ (≤ 3 attempts; feedback,
                                                                   └──────────────────────────────────────────────┼──────────┘  rewritten query, wider k)
                                                                                                                  └─ out of attempts → best attempt, marked low-confidence
```

- **Extract (`extract.js`):** PDF via pdf-parse (page by page), DOCX via mammoth, DOC via word-extractor, TXT/MD/CSV/JSON/HTML/XML/YAML/RTF as text. For images, OCR (tesseract.js) plus a description from the Qwen vision model `Qwen/Qwen3-VL-8B-Instruct`. Scanned PDFs (images only, no text layer) are not OCR'd.
- **Chunk and embed (`vectorStore.js`, `embedder.js`):** ~900-character chunks with 150-character overlap. Embeddings come from **BAAI bge-small-en-v1.5** (384 dims), which runs **locally** through ONNX, so it needs no API credits. It downloads about 35 MB once, into `backend/.cache/`.
- **FAISS:** `IndexFlatIP` over normalised vectors (exact cosine search). It is saved in `backend/data/rag/` (`index.faiss` + `store.json`). At startup the engine checks that the index matches the stored chunks (count, dimensions, model, plus a self-search test) and rebuilds it if they don't.
- **Graph (`ragGraph.js`, LangGraph):** follow-ups are rewritten into standalone questions. Qwen answers only from the retrieved excerpts, cites them as `[n]`, and says NOT_FOUND when the documents don't contain the answer.
- **RAGAS (`ragas.js`):** the three reference-free RAGAS metrics, with the same definitions as the Python `ragas` library and Qwen as the judge:
  - **faithfulness:** the share of the answer's claims that the excerpts support.
  - **answer relevancy:** the cosine similarity between the question and questions generated back from the answer.
  - **context precision:** whether the useful chunks were ranked first.

  If any score is below its threshold, the answer is regenerated with targeted feedback (the unsupported claims, an off-topic warning, or a rewritten query with more chunks). The best attempt is kept. Scores and sources are shown under each document answer.

| Setting (.env, optional) | Default |
|---|---|
| `RAGAS_MIN_FAITHFULNESS` / `RAGAS_MIN_RELEVANCY` / `RAGAS_MIN_CONTEXT_PRECISION` | 0.8 / 0.7 / 0.5 |
| `RAG_MAX_ATTEMPTS`, `RAG_TOP_K` | 3, 6 |
| `EMBED_MODEL`, `VISION_MODEL` | `Xenova/bge-small-en-v1.5`, `Qwen/Qwen3-VL-8B-Instruct` |

Uploads accept up to 10 files at a time, 25 MB each. The document store is shared by everyone using this backend.

## Phone calls (`backend/lib/caller.js` + `voice-agent/`)

```
🔔 "call Charan and ask …" → Qwen: who + questions (resolves "him", "the POC", "this question" from the chat)
   → find the number: message → saved contacts → this chat → uploaded documents → database phone/mobile columns
   → Twilio REST: outbound call, TwiML webhook = Vercel voice agent
Vercel (voice-agent/api/index.py, Python stdlib):  greet → <Gather input="speech"> per question → <Say> goodbye
   → each answer saved to a Twilio Sync document
local app: polls the call → when it ends, reads Sync → one question: the answer · several: a summary + the Q&A
```

- A number is only dialled if it literally appears in the message, the chat, a document or the database; Qwen is never trusted to produce one. Numbers without a country code get `DEFAULT_COUNTRY_CODE` (default `+91`). A name plus a typed number is saved to `backend/data/contacts.json`.
- Twilio state lives in the webhook URL, so the function is stateless. There are no WebSockets (no ConversationRelay). Requests without a valid `X-Twilio-Signature` are rejected.
- The call's progress and result appear in the main chat, and the result has its own 🔔 so it can be mailed.
- **Twilio trial accounts** can only call verified numbers, and every call starts with Twilio's "press any key" message.

Deploy the voice agent (Vercel CLI):

```
cd voice-agent
npx vercel login
npx vercel link --yes --project voice-agent
npx vercel env add TWILIO_ACCOUNT_SID production
npx vercel env add TWILIO_AUTH_TOKEN production --sensitive
npx vercel deploy --prod
```

Then put the production URL in `.env` as `CALL_WEBHOOK_URL=https://<project>.vercel.app` and restart the backend. Use the production domain, not the per-deployment URL: Vercel's deployment protection blocks per-deployment URLs, so Twilio would get a 401. Optional Vercel variables: `CALL_VOICE` (default `Polly.Aditi`), `CALL_LANGUAGE` (default `en-IN`), `ASSISTANT_INTRO`.

## Metadata (`backend/lib/metadata.js`)

Two layers, merged into one catalog that drives SQL generation:

1. **Technical profile (automatic, works for any SQLite file).** Covers tables, columns, types, PK/FK, relationships, row and null counts, distinct counts, min/max/avg, date ranges, top values of categorical columns, and an inferred role for each column (`identifier`, `foreign_key`, `measure`, `dimension`, `date`, `flag`, `text`).
2. **Semantic layer (hand-written).** Lives in `backend/data/<db>.semantic.json`. Holds table/column descriptions, synonyms, units, **business metric definitions with reference SQL** (revenue, AOV, ROAS, CAC, cancellation rate, …), business rules and example questions.

You can view the catalog two ways:
- via the API: `GET /api/db/metadata?db=marketing_analytics.db` (JSON) or `&format=md`
- as files: `npm run metadata` writes `backend/data/<db>.metadata.json` and `.metadata.md`

To add a new database, drop the `.db` into `backend/data/`. It works straight away with the technical profile. Adding a `<name>.semantic.json` makes answers noticeably more accurate.

## Dataset

`backend/data/marketing_analytics.db` holds campaigns (6), customers (120), orders (450) and order_items (693). `marketing_analytics.sql` is the same data as a plain SQL script, for MySQL or Postgres.

## Setup

`.env` (in the project root):

```
PORT=3001
HF_TOKEN=hf_...                  # HuggingFace token WITH Inference Provider credits
HF_MODEL=Qwen/Qwen3.8-27B        # mid-size Qwen, strong at SQL
SQLITE_DB=marketing_analytics.db
NODE_MAILER_USER=you@gmail.com   # Gmail account that created the app password
node_mailer_cred=xxxx xxxx xxxx xxxx   # Gmail app password
# APP_TIMEZONE=Asia/Kolkata      # optional, for triggers
```

Run it by double-clicking **`start.bat`**, or start each half yourself:

```
cd backend  && npm install && npm start     # API on http://127.0.0.1:3001 (localhost only)
cd frontend && npm install && npm run dev   # UI  on http://localhost:5173
```

Tests: `npm test` in `backend/` runs a full conversation (charts, text, mail, schedule, alert). Set `MAIL_DRY_RUN=1` to build emails without sending them.

The first start after installing downloads the embedding model (~35 MB). The first image upload downloads the OCR language data (~10 MB). Both are cached in `backend/.cache/`.

## Hosting

| Part | Where | How |
|---|---|---|
| Frontend | Vercel project `data-2-nlp` (git-connected to `fighterkcs/d2nlp`) | root `vercel.json` builds `frontend/`. `VITE_API_URL` (Vercel env) = backend URL |
| Backend | AWS EC2 (Amazon Linux 2023) at `~/app/backend` | `pm2` (process `sql-agent`, starts on boot) behind **Caddy** (HTTPS, Let's Encrypt) at `https://13-204-84-176.sslip.io` |
| Voice agent | Vercel project `voice-agent` (git-connected, Root Directory `voice-agent`) | deploys on every push to `main` |

The hosted backend requires `APP_ACCESS_KEY` (sent by the website as `x-access-key`; the site asks for it once). Only origins in `CORS_ORIGINS` may call it from a browser. The EC2 security group must allow inbound **80** and **443**.

Update the backend on the server:

```
tar -czf backend.tgz --exclude=node_modules --exclude=.cache --exclude=data/rag --exclude=data/contacts.json --exclude=data/triggers.json backend
scp -i testing.pem backend.tgz ec2-user@13.204.84.176:/tmp/
ssh -i testing.pem ec2-user@13.204.84.176 "cd ~/app && tar -xzf /tmp/backend.tgz && cd backend && npm ci --omit=dev && pm2 restart sql-agent"
```

## Notes

- Triggers are saved in `backend/data/triggers.json` and are re-scheduled every time the backend starts. They **only fire while the backend is running**. To run them around the clock, keep it running as a service (e.g. `pm2` or Windows Task Scheduler).
- The API listens on `127.0.0.1` only, because it can send email from your account.
- Emails contain the answer, a results table, the SQL and a CSV attachment. Charts are not embedded in emails.
