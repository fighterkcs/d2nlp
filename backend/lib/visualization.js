/**
 * lib/visualization.js
 *
 * Decides how a result is shown: a chart (bar / line / pie), a metric card,
 * a browsable table, or plain formatted text — and validates the LLM's
 * suggestion against the real shape of the rows.
 */

const CHARTS = { bar: 'bar_chart', line: 'line_chart', pie: 'pie_chart' };

const isNum = (v) => typeof v === 'number' || typeof v === 'bigint';
const looksLikeTime = (v) => typeof v === 'string' && /^\d{4}(-\d{2})?(-\d{2})?/.test(v);

function buildVisualization(rows, plan, sql) {
    const display = String(plan.display || plan.chart_type || '').toLowerCase();
    const columns = rows.length ? Object.keys(rows[0]) : [];
    const base = { title: plan.title || 'Query result', sql, columns, data: rows };

    if (!rows.length) return { ...base, uiType: 'text' };

    const numericCols = columns.filter(c => rows.some(r => isNum(r[c])) && rows.every(r => r[c] == null || isNum(r[c])));
    const labelCols = columns.filter(c => !numericCols.includes(c));

    // A single number → metric card
    if (rows.length === 1 && columns.length === 1 && numericCols.length === 1 && display !== 'text') {
        return { ...base, uiType: 'metric', metricLabel: numericCols[0].replace(/_/g, ' '), metricValue: rows[0][numericCols[0]] };
    }

    const xKey = columns.includes(plan.x_key) ? plan.x_key : (labelCols[0] || columns[0]);
    const yKey = numericCols.includes(plan.y_key) ? plan.y_key : numericCols.find(c => c !== xKey);
    const chartable = !!yKey && xKey !== yKey && rows.length >= 2 && rows.length <= 60;

    if (CHARTS[display] && chartable) {
        let uiType = CHARTS[display];
        if (uiType === 'pie_chart' && (rows.length > 8 || rows.some(r => Number(r[yKey]) < 0))) uiType = 'bar_chart';
        if (uiType === 'line_chart' && (rows.length < 3 || !rows.every(r => looksLikeTime(r[xKey])))) uiType = 'bar_chart';
        return { ...base, uiType, chartConfig: { xAxisKey: xKey, yAxisKey: yKey } };
    }

    // Big result sets are easier to browse as a table; everything else is formatted text
    if (display === 'table' || rows.length > 15 || columns.length > 6) return { ...base, uiType: 'table' };
    return { ...base, uiType: 'text' };
}

module.exports = { buildVisualization };
