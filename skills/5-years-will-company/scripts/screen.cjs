const fs = require('node:fs');

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function isSource(value) {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function calendarMonth(date) {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
}

function collectDisclosures(disclosures, components, asOf) {
  requireValue(Array.isArray(disclosures), 'disclosures must be an array.');
  for (const row of disclosures) {
    requireValue(row && components.has(row.code), 'A disclosure has a code outside the index.');
    requireValue(isDate(row.period_end) && isDate(row.disclosed_on) && row.period_end <= row.disclosed_on,
      `${row.code}: invalid period end or disclosure date.`);
    requireValue(typeof row.net_income_jpy === 'string' && /^-?(0|[1-9]\d*)$/.test(row.net_income_jpy),
      `${row.code}: net_income_jpy must be an integer string.`);
    requireValue(isSource(row.source), `${row.code}: an HTTPS disclosure source is required.`);
    if (row.disclosed_on > asOf) continue;

    const byPeriod = components.get(row.code).reports;
    const reports = byPeriod.get(row.period_end) ?? [];
    reports.push(row);
    byPeriod.set(row.period_end, reports);
  }
}

function resolvePeriod(periodEnd, reports) {
  if (!reports.length) return { period_end: periodEnd, issue: 'missing' };
  const latestDate = reports.reduce((latest, row) => latest > row.disclosed_on ? latest : row.disclosed_on, '');
  const latest = reports.filter(row => row.disclosed_on === latestDate);
  const amounts = new Set(latest.map(row => BigInt(row.net_income_jpy).toString()));
  const sources = [...new Set(latest.map(row => row.source))].sort();
  if (amounts.size > 1) {
    return { period_end: periodEnd, disclosed_on: latestDate, issue: 'conflicting_amounts', sources };
  }
  return { period_end: periodEnd, disclosed_on: latestDate, net_income_jpy: amounts.values().next().value, sources };
}

function classify(component) {
  const { code, name, fiscal_period_ends: expected, reports } = component;
  const stock = { code, name, complete_history: false };
  if (expected === null) {
    return { ...stock, status: 'pending', issue: 'unverified_fiscal_periods', fiscal_years: [] };
  }
  const irregular = expected.slice(1).some((date, index) => {
    const gap = calendarMonth(expected[index]) - calendarMonth(date);
    return gap < 11 || gap > 13;
  });
  if (irregular) {
    return { ...stock, status: 'pending', issue: 'irregular_fiscal_periods', fiscal_years: [] };
  }
  if ([...reports.keys()].some(date => date > expected[0])) {
    return { ...stock, status: 'pending', issue: 'newer_fiscal_period', fiscal_years: [] };
  }

  const fiscalYears = expected.map(date => resolvePeriod(date, reports.get(date) ?? []));
  const completeHistory = fiscalYears.every(year => !year.issue);
  const hasNonProfit = fiscalYears.some(year => !year.issue && BigInt(year.net_income_jpy) <= 0n);
  let status = 'pending';
  if (hasNonProfit) status = 'excluded';
  else if (completeHistory) status = 'qualified';
  return { ...stock, complete_history: completeHistory, status, fiscal_years: fiscalYears };
}

function run(input) {
  requireValue(input && isDate(input.as_of), 'as_of must be an ISO date.');
  requireValue(isSource(input.component_source), 'An HTTPS index constituent source is required.');
  requireValue(Array.isArray(input.universe) && input.universe.length === 225,
    'The universe must contain all 225 current constituents.');

  const components = new Map();
  for (const stock of input.universe) {
    requireValue(stock && typeof stock.code === 'string' && /^\d[0-9A-Z]{3}$/.test(stock.code) &&
      typeof stock.name === 'string' && stock.name.trim(), 'Invalid constituent code or company name.');
    requireValue(!components.has(stock.code), `Duplicate constituent: ${stock.code}.`);

    const dates = stock.fiscal_period_ends;
    const validPeriods = Array.isArray(dates) && dates.length === 5 && dates.every((date, i) =>
      isDate(date) && date <= input.as_of && (i === 0 || date < dates[i - 1]));
    requireValue(dates === null || validPeriods,
      `${stock.code}: fiscal_period_ends must be null or five distinct dates, newest first.`);
    components.set(stock.code, { ...stock, reports: new Map() });
  }

  collectDisclosures(input.disclosures, components, input.as_of);
  const companies = [...components.values()].map(classify);
  const summary = { constituents: companies.length, complete_history: 0, qualified: 0, excluded: 0, pending: 0 };
  for (const company of companies) {
    summary[company.status]++;
    if (company.complete_history) summary.complete_history++;
  }
  return { as_of: input.as_of, component_source: input.component_source, summary, companies };
}

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/screen.cjs screening-input.json');
  process.exitCode = 2;
} else {
  try {
    const source = fs.readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, '');
    console.log(JSON.stringify(run(JSON.parse(source)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
