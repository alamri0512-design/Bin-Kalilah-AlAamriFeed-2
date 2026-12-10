import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateInvoice } from './invoice-math.mjs';

const draft = (overrides = {}) => ({
  currency: 'OMR',
  lines: [{ qty: '3', unitPrice: '0.100', packKg: '25.125' }],
  taxMode: 'not-applicable',
  ...overrides,
});
const rowResult = (row, overrides = {}) => calculateInvoice(draft({ lines: [row], ...overrides }));
const row = (overrides = {}) => ({ qty: '1', unitPrice: '1', packKg: '1', ...overrides });

test('stable JSON-safe result shape and exact OMR arithmetic', () => {
  const result = calculateInvoice(draft());
  assert.deepEqual(result, {
    currency: 'OMR', scale: 3, lineTotals: ['0.300'], subtotal: '0.300',
    total: '0.300', tax: '0.000', totalBags: '3', totalKg: '75.375',
    errors: { input: null, currency: null, lines: null,
      rows: [{ qty: null, unitPrice: null, packKg: null }], taxMode: null, taxAmount: null },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('sums without floating point or rounding in both currencies', () => {
  for (const [currency, first, second, taxAmount, total] of [
    ['OMR', '0.101', '0.202', '0.003', '0.306'],
    ['AED', '0.10', '0.20', '0.03', '0.33'],
  ]) {
    const result = calculateInvoice(draft({ currency, lines: [row({ unitPrice: first }), row({ unitPrice: second })], taxMode: 'amount', taxAmount }));
    assert.equal(result.total, total);
    assert.equal(result.totalBags, '2');
    assert.equal(result.totalKg, '2');
  }
});

test('big integer arithmetic remains exact beyond safe JS integer range', () => {
  const result = calculateInvoice(draft({ lines: [row({ qty: '9999999', unitPrice: '9999999.000', packKg: '1000' })] }));
  assert.equal(result.subtotal, '99999980000001.000');
  assert.equal(result.totalKg, '9999999000');
  assert.equal(result.totalBags, '9999999');
  const hugeTax = calculateInvoice(draft({ taxMode: 'amount', taxAmount: '9007199254740993.001' }));
  assert.equal(hugeTax.total, '9007199254740993.301');
});

test('Arabic-Indic and Persian digits, ASCII and Arabic decimal separators', () => {
  const result = calculateInvoice(draft({
    lines: [{ qty: ' ٣ ', unitPrice: '۱۲٫۳۴۵', packKg: '٢٥.۱۲۵' }],
    taxMode: 'amount', taxAmount: '٠٫۰۰۵',
  }));
  assert.equal(result.subtotal, '37.035');
  assert.equal(result.tax, '0.005');
  assert.equal(result.total, '37.040');
  assert.equal(result.totalKg, '75.375');
});

test('pending tax never assumes zero or uses stale input', () => {
  const result = calculateInvoice(draft({ taxMode: 'pending', taxAmount: 'not a number' }));
  assert.equal(result.subtotal, '0.300');
  assert.equal(result.tax, null);
  assert.equal(result.total, null);
  assert.equal(result.errors.taxAmount, null);
});

test('not-applicable explicitly supplies zero and ignores stale input', () => {
  const result = calculateInvoice(draft({ currency: 'AED', lines: [row({ qty: '3', unitPrice: '0.10' })], taxAmount: '999' }));
  assert.equal(result.tax, '0.00');
  assert.equal(result.total, '0.30');
});

test('manual tax distinguishes blank from explicit zero', () => {
  for (const taxAmount of ['', '  ', undefined, null]) {
    const result = calculateInvoice(draft({ taxMode: 'amount', taxAmount }));
    assert.equal(result.tax, null);
    assert.equal(result.total, null);
    assert.equal(result.errors.taxAmount, 'required');
  }
  for (const taxAmount of ['0', '0.000', '٠٫٠٠٠']) {
    const result = calculateInvoice(draft({ taxMode: 'amount', taxAmount }));
    assert.equal(result.tax, '0.000');
    assert.equal(result.total, '0.300');
  }
});

test('blank required row inputs stay pending; explicit zeros are valid', () => {
  for (const field of ['qty', 'unitPrice']) {
    for (const value of ['', ' ', null, undefined]) {
      const result = rowResult(row({ [field]: value }));
      assert.equal(result.lineTotals[0], null);
      assert.equal(result.subtotal, null);
      assert.equal(result.total, null);
      assert.equal(result.errors.rows[0][field], 'required');
    }
  }
  const zero = rowResult({ qty: '0', unitPrice: '0.000', packKg: '0' });
  assert.equal(zero.total, '0.000');
  assert.equal(zero.totalBags, '0');
  assert.equal(zero.totalKg, '0');
});

test('optional pack leaves weight unknown without affecting monetary totals', () => {
  for (const packKg of ['', ' ', undefined, null]) {
    const result = rowResult(row({ packKg }));
    assert.equal(result.totalKg, null);
    assert.equal(result.total, '1.000');
    assert.equal(result.errors.rows[0].packKg, null);
  }
  const result = rowResult(row({ packKg: 'oops' }));
  assert.equal(result.totalKg, null);
  assert.equal(result.total, '1.000');
  assert.equal(result.totalBags, '1');
  assert.equal(result.errors.rows[0].packKg, 'invalid_format');
});

test('currency must be a supported exact currency code', () => {
  for (const currency of ['USD', 'omr', ' OMR ', '', null, 3, '__proto__', 'constructor', 'toString']) {
    const result = calculateInvoice(draft({ currency }));
    assert.equal(result.scale, null);
    assert.equal(result.subtotal, null);
    assert.equal(result.tax, null);
    assert.equal(result.total, null);
    assert.deepEqual(result.lineTotals, [null]);
    assert.equal(result.errors.currency, 'unsupported_currency');
    assert.doesNotThrow(() => JSON.stringify(result));
  }
});

test('unsupported or missing tax mode is rejected, never defaulted', () => {
  for (const taxMode of [undefined, null, '', 'auto', '5%', 'AMOUNT', 0, {}, []]) {
    const result = calculateInvoice(draft({ taxMode, taxAmount: '10' }));
    assert.equal(result.tax, null);
    assert.equal(result.total, null);
    assert.equal(result.errors.taxMode, 'unsupported_tax_mode');
  }
});

test('currency precision is enforced without rounding, including trailing zeros', () => {
  for (const [currency, value] of [['OMR', '1.0000'], ['AED', '1.001'], ['AED', '0.000']]) {
    const result = rowResult(row({ unitPrice: value }), { currency, taxMode: 'amount', taxAmount: value });
    assert.equal(result.errors.rows[0].unitPrice, 'overprecision');
    assert.equal(result.errors.taxAmount, 'overprecision');
    assert.equal(result.total, null);
  }
  assert.equal(rowResult(row({ packKg: '1.0000' })).errors.rows[0].packKg, 'overprecision');
});

test('whole-bag format and inclusive maxima are enforced exactly', () => {
  for (const qty of ['1.0', '١٫٠', '-1', '+1', '1e2', '1,000']) {
    assert.equal(rowResult(row({ qty })).errors.rows[0].qty, 'invalid_format');
  }
  assert.equal(rowResult(row({ qty: '9999999' })).errors.rows[0].qty, null);
  assert.equal(rowResult(row({ qty: '10000000' })).errors.rows[0].qty, 'out_of_range');
  for (const currency of ['OMR', 'AED']) {
    assert.equal(rowResult(row({ unitPrice: '9999999' }), { currency }).errors.rows[0].unitPrice, null);
    const above = currency === 'OMR' ? '9999999.001' : '9999999.01';
    assert.equal(rowResult(row({ unitPrice: above }), { currency }).errors.rows[0].unitPrice, 'out_of_range');
  }
  assert.equal(rowResult(row({ packKg: '1000.000' })).errors.rows[0].packKg, null);
  assert.equal(rowResult(row({ packKg: '1000.001' })).errors.rows[0].packKg, 'out_of_range');
});

test('malicious and ambiguous numeric text is never coerced or evaluated', () => {
  const bad = ['NaN', 'Infinity', '-Infinity', '1e3', '0x10', '0b10', '+1', '-0', '−1',
    '.5', '1.', '1,5', '1,000', '١٬٠٠٠', '1_000', '1 000', '1\u00a0000',
    '1..2', '1.2٫3', '１２', '1/2', '1;alert(1)', '<script>1</script>',
    '1\n2', '1\u0000', '1\u200b', '\u202e1', '1n', '1%', 'OMR 1'];
  for (const value of bad) {
    const result = rowResult({ qty: value, unitPrice: value, packKg: value }, { taxMode: 'amount', taxAmount: value });
    assert.deepEqual(result.errors.rows[0], { qty: 'invalid_format', unitPrice: 'invalid_format', packKg: 'invalid_format' }, value);
    assert.equal(result.errors.taxAmount, 'invalid_format', value);
    assert.equal(result.total, null);
  }
});

test('non-string numeric input cannot invoke custom coercion', () => {
  const poison = { toString() { throw new Error('must not coerce'); }, valueOf() { throw new Error('must not coerce'); } };
  for (const value of [1, 0, NaN, Infinity, 1n, true, [], {}, poison]) {
    const result = rowResult({ qty: value, unitPrice: value, packKg: value }, { taxMode: 'amount', taxAmount: value });
    assert.deepEqual(result.errors.rows[0], { qty: 'invalid_type', unitPrice: 'invalid_type', packKg: 'invalid_type' });
    assert.equal(result.errors.taxAmount, 'invalid_type');
    assert.doesNotThrow(() => JSON.stringify(result));
  }
});

test('excessive strings have bounded parsing work', () => {
  const result = rowResult(row({ qty: '9'.repeat(10000) }));
  assert.equal(result.errors.rows[0].qty, 'input_too_long');
});

test('incomplete lines do not silently disappear or yield a partial subtotal', () => {
  const result = calculateInvoice(draft({ lines: [row(), row({ unitPrice: '' })] }));
  assert.deepEqual(result.lineTotals, ['1.000', null]);
  assert.equal(result.subtotal, null);
  assert.equal(result.total, null);
  assert.equal(result.totalBags, '2');
  assert.equal(result.totalKg, '2');
  for (const lines of [[], null, undefined, {}, 'no']) {
    const invalid = calculateInvoice(draft({ lines }));
    assert.equal(invalid.subtotal, null);
    assert.equal(invalid.totalBags, null);
    assert.equal(invalid.totalKg, null);
    assert.ok(invalid.errors.lines);
  }
  for (const lines of [[null], [7], new Array(1)]) {
    const invalid = calculateInvoice(draft({ lines }));
    assert.deepEqual(invalid.lineTotals, [null]);
    assert.equal(invalid.errors.rows[0].qty, 'required');
  }
});

test('invalid top-level input remains serializable and deterministic', () => {
  for (const input of [null, 42, 'text', true, []]) {
    const result = calculateInvoice(input);
    assert.equal(result.errors.input, 'invalid_type');
    assert.equal(result.total, null);
    assert.doesNotThrow(() => JSON.stringify(result));
  }
  assert.equal(calculateInvoice().total, null);
});

test('does not mutate frozen input or return shared mutable state', () => {
  const input = Object.freeze(draft({ lines: Object.freeze([Object.freeze(row())]) }));
  const first = calculateInvoice(input);
  const second = calculateInvoice(input);
  assert.deepEqual(first, second);
  first.errors.rows[0].qty = 'changed';
  first.lineTotals[0] = 'changed';
  assert.equal(second.errors.rows[0].qty, null);
  assert.equal(second.lineTotals[0], '1.000');
});
