/**
 * lib/rag/extract.js
 *
 * Turns an uploaded file into text segments: [{ text, page }].
 *   PDF            → pdf-parse (per page)
 *   DOCX / DOC     → mammoth / word-extractor
 *   TXT, MD, CSV, JSON, HTML, XML, LOG → read as UTF-8 (HTML/XML tags stripped)
 *   Images         → OCR (tesseract.js) + a description from a Qwen vision model, when available
 */
const path = require('path');
const { describeImage } = require('../llmClient');

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.html', '.htm', '.xml', '.yaml', '.yml', '.rtf']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);
const SUPPORTED = ['.pdf', '.docx', '.doc', ...TEXT_EXT, ...IMAGE_EXT];

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff' };

let ocrWorker = null;
async function getOcrWorker() {
    if (!ocrWorker) {
        const { createWorker } = require('tesseract.js');
        ocrWorker = createWorker('eng', 1, { cachePath: path.join(__dirname, '..', '..', '.cache', 'tesseract') })
            .catch(err => { ocrWorker = null; throw err; });
    }
    return ocrWorker;
}

const stripTags = s => s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

async function extractPdf(buffer) {
    const { PDFParse } = require('pdf-parse');
    const parser = new PDFParse({ data: new Uint8Array(buffer) });
    try {
        const r = await parser.getText();
        const pages = (r.pages || []).map(p => ({ text: p.text, page: p.num })).filter(p => p.text.trim());
        return pages.length ? pages : [{ text: r.text || '', page: null }];
    } finally {
        await parser.destroy().catch(() => {});
    }
}

async function extractImage(buffer, ext) {
    const parts = [];
    const [ocr, vision] = await Promise.allSettled([
        getOcrWorker().then(w => w.recognize(buffer)).then(r => r.data.text),
        describeImage(`data:${IMAGE_MIME[ext]};base64,${buffer.toString('base64')}`)
    ]);
    if (vision.status === 'fulfilled' && vision.value.trim()) parts.push(`Image description:\n${vision.value.trim()}`);
    else if (vision.status === 'rejected') console.warn(`[RAG] Vision model unavailable (${vision.reason.message}); using OCR only.`);
    if (ocr.status === 'fulfilled' && ocr.value.replace(/\s/g, '').length >= 3) parts.push(`Text found in the image (OCR):\n${ocr.value.trim()}`);
    else if (ocr.status === 'rejected') console.warn(`[RAG] OCR failed: ${ocr.reason.message}`);
    return [{ text: parts.join('\n\n'), page: null }];
}

/** extractText(buffer, filename) → [{ text, page }] ; throws on unsupported or unreadable files. */
async function extractText(buffer, filename) {
    const ext = path.extname(filename).toLowerCase();
    let segments;

    if (ext === '.pdf') segments = await extractPdf(buffer);
    else if (ext === '.docx') {
        const mammoth = require('mammoth');
        segments = [{ text: (await mammoth.extractRawText({ buffer })).value, page: null }];
    } else if (ext === '.doc') {
        const WordExtractor = require('word-extractor');
        const doc = await new WordExtractor().extract(buffer);
        segments = [{ text: doc.getBody(), page: null }];
    } else if (TEXT_EXT.has(ext)) {
        let text = buffer.toString('utf8').replace(/^﻿/, '');
        if (['.html', '.htm', '.xml'].includes(ext)) text = stripTags(text);
        if (ext === '.rtf') text = text.replace(/\\[a-z]+-?\d* ?|[{}]/gi, ' ');
        segments = [{ text, page: null }];
    } else if (IMAGE_EXT.has(ext)) segments = await extractImage(buffer, ext);
    else throw new Error(`Unsupported file type "${ext || filename}". Supported: ${SUPPORTED.join(' ')}`);

    segments = segments.map(s => ({ ...s, text: s.text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() })).filter(s => s.text);
    if (!segments.length) throw new Error(IMAGE_EXT.has(ext) ? 'No readable content found in the image.' : 'No text could be extracted (is it a scanned PDF or an empty file?).');
    return segments;
}

module.exports = { extractText, SUPPORTED };
