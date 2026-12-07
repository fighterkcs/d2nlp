import React from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  LineChart, Line,
  PieChart, Pie, Cell,
  ResponsiveContainer
} from 'recharts';

const CHART_COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16', '#f97316', '#14b8a6'];

function formatLabel(val) {
  if (val === null || val === undefined) return '';
  return String(val);
}

/** Prepare data for Recharts: label + numeric value per row */
function prepareChartData(data, xAxisKey, yAxisKey) {
  return (data || []).slice(0, 20).map((row, idx) => ({
    ...row,
    _chartLabel: formatLabel(row[xAxisKey] ?? `Item ${idx + 1}`),
    _chartValue: Number(row[yAxisKey]) || 0
  }));
}

// ──────────────────────────────────────────────────────────────────────
// RECHARTS-BASED CHART RENDERERS
// ──────────────────────────────────────────────────────────────────────

function RealBarChart({ data, xAxisKey, yAxisKey, title }) {
  const chartData = prepareChartData(data, xAxisKey, yAxisKey);
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 700, color: '#334155', marginBottom: 12 }}>
        {title || `${yAxisKey} by ${xAxisKey}`}
      </div>
      <ResponsiveContainer width="100%" height={Math.max(200, chartData.length * 36)}>
        <BarChart data={chartData} layout="vertical" margin={{ top: 5, right: 30, left: 80, bottom: 5 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
          <XAxis type="number" tick={{ fontSize: 11, fill: '#475569' }} />
          <YAxis type="category" dataKey="_chartLabel" tick={{ fontSize: 11, fill: '#475569' }} width={75} />
          <Tooltip
            contentStyle={{ borderRadius: 8, border: '1px solid #e2e8f0', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}
            formatter={(value) => [typeof value === 'number' ? value.toLocaleString() : value, yAxisKey]}
          />
          <Bar dataKey="_chartValue" fill="#6366f1" radius={[0, 4, 4, 0]} name={yAxisKey}>
            {chartData.map((_, idx) => (
              <Cell key={idx} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function RealLineChart({ data, xAxisKey, yAxisKey, title }) {
  const chartData = prepareChartData(data, xAxisKey, yAxisKey);
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 700, color: '#334155', marginBottom: 12 }}>
        {title || `${yAxisKey} over ${xAxisKey}`}
      </div>
      <ResponsiveContainer width="100%" height={280}>
        <LineChart data={chartData} margin={{ top: 5, right: 30, left: 20, bottom: 5 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
          <XAxis dataKey="_chartLabel" tick={{ fontSize: 10, fill: '#475569' }} angle={-20} textAnchor="end" height={50} />
          <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
          <Tooltip
            contentStyle={{ borderRadius: 8, border: '1px solid #e2e8f0', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}
            formatter={(value) => [typeof value === 'number' ? value.toLocaleString() : value, yAxisKey]}
          />
          <Line type="monotone" dataKey="_chartValue" stroke="#6366f1" strokeWidth={2.5} dot={{ r: 4, fill: '#6366f1' }} activeDot={{ r: 6 }} name={yAxisKey} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function RealPieChart({ data, xAxisKey, yAxisKey, title }) {
  const chartData = prepareChartData(data, xAxisKey, yAxisKey).slice(0, 8);
  const total = chartData.reduce((sum, d) => sum + d._chartValue, 0) || 1;

  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 700, color: '#334155', marginBottom: 12 }}>
        {title || 'Distribution'}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 20, flexWrap: 'wrap' }}>
        <ResponsiveContainer width={260} height={260}>
          <PieChart>
            <Pie
              data={chartData}
              dataKey="_chartValue"
              nameKey="_chartLabel"
              cx="50%"
              cy="50%"
              outerRadius={100}
              innerRadius={50}
              paddingAngle={2}
              label={({ _chartLabel, _chartValue }) => `${_chartLabel}: ${Math.round((_chartValue / total) * 100)}%`}
              labelLine={{ stroke: '#94a3b8', strokeWidth: 1 }}
            >
              {chartData.map((_, idx) => (
                <Cell key={idx} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
              ))}
            </Pie>
            <Tooltip formatter={(value) => [value.toLocaleString(), yAxisKey]} />
          </PieChart>
        </ResponsiveContainer>
        {/* Legend */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {chartData.map((item, idx) => (
            <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: CHART_COLORS[idx % CHART_COLORS.length] }} />
              <span style={{ fontSize: 11, color: '#334155', fontWeight: 600 }}>{item._chartLabel}</span>
              <span style={{ fontSize: 11, color: '#6366f1', fontWeight: 700 }}>{item._chartValue.toLocaleString()} ({Math.round((item._chartValue / total) * 100)}%)</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────
// MAIN VISUALIZATION CARD
// ──────────────────────────────────────────────────────────────────────

function ChartBody({ visualization }) {
  if (!visualization) return null;

  const { uiType, title, metricLabel, metricValue, chartConfig, data, columns } = visualization;

  // ─── STANDARD METRIC CARD RENDERER ─────────────────────────────────
  if (uiType === 'metric_card' || uiType === 'metric') {
    return (
      <div className="output-box-card" style={{ textAlign: 'center', padding: '24px', background: '#ffffff', borderRadius: 12, border: '1px solid #e2e8f0' }}>
        <div style={{ fontSize: 13, textTransform: 'uppercase', color: '#6366f1', fontWeight: 700, letterSpacing: '0.5px' }}>
          {metricLabel || title || 'METRIC'}
        </div>
        <div style={{ fontSize: 42, fontWeight: 800, color: '#1e293b', margin: '12px 0' }}>
          {typeof metricValue === 'number' ? metricValue.toLocaleString() : metricValue}
        </div>
      </div>
    );
  }

  // ─── STANDARD BAR CHART RENDERER ──────────────────────────────────
  if (uiType === 'bar_chart' && data && data.length > 0) {
    const xAxisKey = chartConfig?.xAxisKey;
    const yAxisKey = chartConfig?.yAxisKey;
    return (
      <div className="output-box-card">
        <RealBarChart data={data} xAxisKey={xAxisKey} yAxisKey={yAxisKey} title={title} />
      </div>
    );
  }

  // ─── STANDARD PIE CHART RENDERER ──────────────────────────────────
  if (uiType === 'pie_chart' && data && data.length > 0) {
    const xAxisKey = chartConfig?.xAxisKey;
    const yAxisKey = chartConfig?.yAxisKey;
    return (
      <div className="output-box-card">
        <RealPieChart data={data} xAxisKey={xAxisKey} yAxisKey={yAxisKey} title={title} />
      </div>
    );
  }

  // ─── STANDARD LINE CHART RENDERER ──────────────────────────────────
  if (uiType === 'line_chart' && data && data.length > 0) {
    const xAxisKey = chartConfig?.xAxisKey;
    const yAxisKey = chartConfig?.yAxisKey;
    return (
      <div className="output-box-card">
        <RealLineChart data={data} xAxisKey={xAxisKey} yAxisKey={yAxisKey} title={title} />
      </div>
    );
  }

  // ─── STANDARD TABLE RENDERER ──────────────────────────────────────
  if (uiType === 'table' && data && data.length > 0) {
    const cols = columns || Object.keys(data[0]);

    return (
      <div className="output-box-card">
        <div className="output-box-header">
          <div className="output-box-title">{title || 'Results'}</div>
        </div>
        <div style={{ overflowX: 'auto', marginTop: 10 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ background: '#f1f5f9', textAlign: 'left' }}>
                {cols.map(c => (
                  <th key={c} style={{ padding: '8px 12px', color: '#475569', fontWeight: 600, borderBottom: '1px solid #cbd5e1' }}>
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.slice(0, 100).map((row, rIdx) => (
                <tr key={rIdx} style={{ borderBottom: '1px solid #f1f5f9' }}>
                  {cols.map(c => (
                    <td key={c} style={{ padding: '8px 12px', color: '#334155' }}>
                      {fmt(row[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return null;
}

function fmt(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return String(v);
}

export default function VisualizationCard({ visualization }) {
  if (!visualization) return null;
  const empty = !visualization.data || visualization.data.length === 0;
  return (
    <div>
      {!empty && visualization.uiType !== 'text' && <ChartBody visualization={visualization} />}
    </div>
  );
}
