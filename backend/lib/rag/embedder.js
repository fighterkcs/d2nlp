/**
 * lib/rag/embedder.js
 *
 * Local sentence embedder (runs on this machine via ONNX — no API credits, works offline
 * after the first download). Default: BAAI bge-small-en-v1.5 (384 dims), a strong small
 * retrieval model. Vectors are L2-normalised so FAISS inner product = cosine similarity.
 *
 *   EMBED_MODEL – default Xenova/bge-small-en-v1.5 (any transformers.js feature-extraction model)
 */
const path = require('path');

const EMBED_MODEL = process.env.EMBED_MODEL || 'Xenova/bge-small-en-v1.5';
const CACHE_DIR = path.join(__dirname, '..', '..', '.cache', 'models');
// bge models retrieve better when the *query* (not the passage) carries this instruction
const QUERY_PREFIX = /bge/i.test(EMBED_MODEL) ? 'Represent this sentence for searching relevant passages: ' : '';
const BATCH = 32;

let extractorPromise = null;
let dims = null;

function loadExtractor() {
    if (!extractorPromise) {
        extractorPromise = (async () => {
            const { pipeline, env } = await import('@huggingface/transformers');
            env.cacheDir = CACHE_DIR;
            const ext = await pipeline('feature-extraction', EMBED_MODEL, { dtype: 'q8' });
            const probe = await ext(['warm up'], { pooling: 'cls', normalize: true });
            dims = probe.dims[1];
            return ext;
        })().catch(err => { extractorPromise = null; throw err; });
    }
    return extractorPromise;
}

/** embed(texts, { query }) → number[][] (normalised). */
async function embed(texts, { query = false } = {}) {
    const ext = await loadExtractor();
    const input = texts.map(t => (query ? QUERY_PREFIX : '') + String(t).replace(/\s+/g, ' ').slice(0, 2000));
    const out = [];
    for (let i = 0; i < input.length; i += BATCH) {
        const t = await ext(input.slice(i, i + BATCH), { pooling: 'cls', normalize: true });
        out.push(...t.tolist());
    }
    return out;
}

const cosine = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0); // vectors are normalised

module.exports = { embed, loadExtractor, cosine, EMBED_MODEL, getDims: () => dims };
