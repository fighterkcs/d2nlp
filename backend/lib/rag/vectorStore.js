/**
 * lib/rag/vectorStore.js
 *
 * Document knowledge base backed by FAISS (faiss-node, IndexFlatIP over normalised vectors =
 * exact cosine search). Persisted in backend/data/rag/:
 *   index.faiss  – the FAISS index
 *   store.json   – documents + chunk texts, in the same order as the vectors in the index
 *
 * initRag() loads the embedder and the index and checks they agree (vector count = chunk count,
 * dimensions = embedder dims). If anything is missing or inconsistent, the index is rebuilt from
 * the stored chunk texts, so the store always starts in a consistent state.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { IndexFlatIP } = require('faiss-node');
const { embed, loadExtractor, getDims, EMBED_MODEL } = require('./embedder');
const { extractText } = require('./extract');

const RAG_DIR = path.join(__dirname, '..', '..', 'data', 'rag');
const INDEX_FILE = path.join(RAG_DIR, 'index.faiss');
const STORE_FILE = path.join(RAG_DIR, 'store.json');

const CHUNK_SIZE = Number(process.env.RAG_CHUNK_SIZE) || 900;     // characters
const CHUNK_OVERLAP = Number(process.env.RAG_CHUNK_OVERLAP) || 150;

let index = null;
let store = { model: EMBED_MODEL, docs: [], chunks: [] }; // chunks[i] ↔ vector i
let initPromise = null;
let status = { ready: false, state: 'starting', error: null };
let queue = Promise.resolve(); // serialises writes (upload / delete)

// ---------- chunking ----------
/** Splits text into ~CHUNK_SIZE pieces on paragraph → sentence → word boundaries, with overlap. */
function chunkText(text) {
    const pieces = [];
    const split = (t, seps) => {
        if (t.length <= CHUNK_SIZE) { pieces.push(t); return; }
        if (!seps.length) { for (let i = 0; i < t.length; i += CHUNK_SIZE) pieces.push(t.slice(i, i + CHUNK_SIZE)); return; }
        const [sep, ...rest] = seps;
        for (const part of t.split(sep)) if (part.trim()) split(part, rest);
    };
    split(text, ['\n\n', '\n', /(?<=[.!?])\s+/, ' ']);

    // greedily merge small pieces back up to CHUNK_SIZE, carrying an overlap tail into the next chunk
    const chunks = [];
    let cur = '';
    for (const p of pieces.map(s => s.trim()).filter(Boolean)) {
        if (cur && (cur.length + p.length + 1) > CHUNK_SIZE) {
            chunks.push(cur);
            const tail = cur.slice(-CHUNK_OVERLAP);
            cur = (tail.includes(' ') ? tail.slice(tail.indexOf(' ') + 1) : tail) + ' ' + p;
        } else cur = cur ? `${cur} ${p}` : p;
    }
    if (cur.trim()) chunks.push(cur);
    return chunks.filter(c => c.replace(/\W/g, '').length >= 10);
}

/** What gets embedded for a chunk: the file name gives retrieval a little document context. */
const chunkInput = c => `${c.docName}\n${c.text}`;

// ---------- persistence ----------
function save() {
    fs.mkdirSync(RAG_DIR, { recursive: true });
    const tmp = STORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store));
    fs.renameSync(tmp, STORE_FILE);
    if (index.ntotal() > 0) index.write(INDEX_FILE);
    else fs.rmSync(INDEX_FILE, { force: true });
}

async function rebuildIndex() {
    index = new IndexFlatIP(getDims());
    if (store.chunks.length) {
        console.log(`[RAG] Re-embedding ${store.chunks.length} chunks to rebuild the FAISS index…`);
        const vecs = await embed(store.chunks.map(chunkInput));
        index.add(vecs.flat());
    }
    store.model = EMBED_MODEL;
    save();
}

// ---------- init ----------
function initRag() {
    if (!initPromise) {
        initPromise = (async () => {
            status = { ready: false, state: 'loading embedder', error: null };
            await loadExtractor();
            const dims = getDims();

            if (fs.existsSync(STORE_FILE)) store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
            let ok = false;
            if (fs.existsSync(INDEX_FILE)) {
                try {
                    index = IndexFlatIP.read(INDEX_FILE);
                    ok = index.getDimension() === dims && index.ntotal() === store.chunks.length && store.model === EMBED_MODEL;
                } catch { ok = false; }
            } else ok = store.chunks.length === 0;

            if (!ok) await rebuildIndex();
            else if (!index) index = new IndexFlatIP(dims);

            // self-test: the index must return a stored chunk as its own nearest neighbour
            if (store.chunks.length) {
                const [v] = await embed([chunkInput(store.chunks[0])]);
                const hit = index.search(v, 1);
                if (hit.labels[0] !== 0 && hit.distances[0] < 0.99) await rebuildIndex();
            }

            status = { ready: true, state: 'ready', error: null };
            console.log(`   RAG:   ready — FAISS IndexFlatIP (${dims} dims, ${EMBED_MODEL}), ${store.docs.length} docs / ${index.ntotal()} chunks`);
        })().catch(err => {
            initPromise = null;
            status = { ready: false, state: 'error', error: err.message };
            console.error('[RAG] Initialisation failed:', err.message);
            throw err;
        });
    }
    return initPromise;
}

// ---------- documents ----------
/** addDocument(buffer, filename, mimetype) → doc summary. Extract → chunk → embed → add to FAISS. */
function addDocument(buffer, filename, mimetype) {
    const job = queue.then(async () => {
        await initRag();
        const segments = await extractText(buffer, filename);
        const docId = 'doc_' + crypto.randomBytes(4).toString('hex');
        const newChunks = [];
        for (const seg of segments) {
            for (const text of chunkText(seg.text)) newChunks.push({ docId, docName: filename, page: seg.page, text });
        }
        if (!newChunks.length) throw new Error('The file has too little text to index.');

        const vecs = await embed(newChunks.map(chunkInput));
        index.add(vecs.flat());
        store.chunks.push(...newChunks);
        const doc = {
            id: docId, name: filename, type: mimetype || path.extname(filename).slice(1), size: buffer.length,
            chunks: newChunks.length, pages: segments.some(s => s.page) ? segments.length : null, addedAt: new Date().toISOString()
        };
        store.docs.push(doc);
        save();
        console.log(`[RAG] Indexed "${filename}": ${newChunks.length} chunks (total ${index.ntotal()})`);
        return doc;
    });
    queue = job.catch(() => {});
    return job;
}

function removeDocument(docId) {
    const job = queue.then(async () => {
        await initRag();
        if (!store.docs.some(d => d.id === docId)) return false;
        const ids = store.chunks.map((c, i) => (c.docId === docId ? i : -1)).filter(i => i >= 0);
        if (ids.length) index.removeIds(ids); // IndexFlat compacts in order, so chunk positions stay aligned
        store.chunks = store.chunks.filter(c => c.docId !== docId);
        store.docs = store.docs.filter(d => d.id !== docId);
        if (index.ntotal() !== store.chunks.length) await rebuildIndex();
        else save();
        return true;
    });
    queue = job.catch(() => {});
    return job;
}

/** search(query, k) → [{ text, docName, page, score }] best first. */
async function search(query, k = 6) {
    await initRag();
    if (!index.ntotal()) return [];
    const [v] = await embed([query], { query: true });
    const r = index.search(v, Math.min(k, index.ntotal()));
    return r.labels.map((label, i) => ({ ...store.chunks[label], score: r.distances[i] })).filter(c => c.text);
}

function getStatus() {
    return { ...status, model: EMBED_MODEL, dims: getDims(), chunks: index ? index.ntotal() : 0, docs: store.docs };
}

module.exports = { initRag, addDocument, removeDocument, search, getStatus, chunkText };
