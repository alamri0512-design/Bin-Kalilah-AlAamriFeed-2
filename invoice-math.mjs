/**
 * Preview-only invoice draft arithmetic. No persistence, network, tax rates,
 * rounding, serial numbers, or ledger effects. All numeric inputs are strings.
 *
 * Decimal inputs accept ASCII '.' or Arabic decimal separator '\u066b', never
 * commas/group separators, signs, exponents, or partial decimals such as '.5'.
 * ASCII, Arabic-Indic, and Persian digits may be mixed. Surrounding whitespace
 * is ignored. Currency codes are exact, uppercase OMR (3) or AED (2).
 *
 * Return values are plain JSON-safe data. Money uses fixed currency decimals;
 * kg uses up to three decimals with trailing zeros removed; bags use integers.
 * Blank required fields return 'required', not zero. Blank packKg is optional
 * and leaves totalKg unknown. Each aggregate is independently available only
 * when all of its contributing fields are known and valid. Invalid packKg does
 * not suppress money or bags. An empty invoice has unknown aggregates.
 *
 * errors: { input, currency, lines, rows: [{ qty, unitPrice, packKg }],
 *           taxMode, taxAmount }; each field is null or a machine-readable code.
 * Tax 'pending' ignores stale taxAmount and leaves tax/total null, while line
 * arithmetic remains available. 'not-applicable' explicitly supplies zero.
 * 'amount' requires a manually entered amount, including explicit zero.
 */

const SCALES = Object.freeze({ OMR: 3, AED: 2 });
const MAX_BAGS = 9999999n;
const MAX_PRICE = 9999999n;
const MAX_PACK_MILLIKG = 1000000n;
// Bound parsing work without converting numeric strings to floating point.
const MAX_INPUT_LENGTH = 128;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseDecimal(value, scale, maximum = null, whole = false) {
  if (value === undefined || value === null) return { error: 'required' };
  if (typeof value !== 'string') return { error: 'invalid_type' };
  if (value.length > MAX_INPUT_LENGTH) return { error: 'input_too_long' };
  const text = value.trim().replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) =>
    String(digit.charCodeAt(0) - (digit <= '\u0669' ? 0x0660 : 0x06f0))
  ).replace(/\u066b/g, '.');
  if (text === '') return { error: 'required' };
  if (!(whole ? /^\d+$/ : /^\d+(?:\.\d+)?$/).test(text)) {
    return { error: 'invalid_format' };
  }
  const [integer, fraction = ''] = text.split('.');
  if (fraction.length > scale) return { error: 'overprecision' };
  const units = BigInt(integer) * (10n ** BigInt(scale)) + BigInt(fraction.padEnd(scale, '0') || '0');
  if (maximum !== null && units > maximum) return { error: 'out_of_range' };
  return { units, error: null };
}

function format(units, scale, trim = false) {
  if (scale === 0) return units.toString();
  const digits = units.toString().padStart(scale + 1, '0');
  const integer = digits.slice(0, -scale);
  const fraction = digits.slice(-scale);
  if (!trim) return `${integer}.${fraction}`;
  const short = fraction.replace(/0+$/, '');
  return short ? `${integer}.${short}` : integer;
}

/** Calculate a draft without mutating inputs. See module documentation above. */
export function calculateInvoice(input = {}) {
  const validInput = isRecord(input);
  const draft = validInput ? input : {};
  const { currency, lines, taxMode, taxAmount } = draft;
  const scale = typeof currency === 'string' && Object.hasOwn(SCALES, currency) ? SCALES[currency] : null;
  const errors = {
    input: validInput ? null : 'invalid_type',
    currency: scale === null ? 'unsupported_currency' : null,
    lines: !Array.isArray(lines) ? 'invalid_type' : lines.length === 0 ? 'required' : null,
    rows: [],
    taxMode: ['pending', 'not-applicable', 'amount'].includes(taxMode) ? null : 'unsupported_tax_mode',
    taxAmount: null,
  };
  const result = {
    currency: typeof currency === 'string' ? currency : null,
    scale,
    lineTotals: [],
    subtotal: null,
    total: null,
    tax: null,
    totalBags: null,
    totalKg: null,
    errors,
  };
  let subtotal = 0n;
  let bags = 0n;
  let milliKg = 0n;
  let moneyKnown = scale !== null && !errors.lines;
  let bagsKnown = !errors.lines;
  let kgKnown = !errors.lines;
  if (Array.isArray(lines)) {
    // Array.from also visits sparse slots, which are incomplete rows, not zero.
    for (const line of Array.from(lines)) {
      const row = isRecord(line) ? line : {};
      const qty = parseDecimal(row.qty, 0, MAX_BAGS, true);
      // Validate price syntax even when currency is unsupported; do not guess
      // its precision or calculate monetary results in an unknown currency.
      const price = parseDecimal(row.unitPrice, scale ?? 3,
        scale === null ? null : MAX_PRICE * (10n ** BigInt(scale)));
      const pack = parseDecimal(row.packKg, 3, MAX_PACK_MILLIKG);
      const packError = pack.error === 'required' ? null : pack.error;
      errors.rows.push({ qty: qty.error, unitPrice: price.error, packKg: packError });
      if (qty.error || price.error || scale === null) {
        moneyKnown = false;
        result.lineTotals.push(null);
      } else {
        const amount = qty.units * price.units;
        subtotal += amount;
        result.lineTotals.push(format(amount, scale));
      }
      if (qty.error) bagsKnown = false;
      else bags += qty.units;
      if (qty.error || pack.error) kgKnown = false;
      else milliKg += qty.units * pack.units;
    }
  }
  if (moneyKnown) result.subtotal = format(subtotal, scale);
  if (bagsKnown) result.totalBags = bags.toString();
  if (kgKnown) result.totalKg = format(milliKg, 3, true);

  let taxUnits = null;
  if (taxMode === 'not-applicable') taxUnits = 0n;
  if (taxMode === 'amount') {
    const entered = parseDecimal(taxAmount, scale ?? 3);
    errors.taxAmount = entered.error;
    if (!entered.error) taxUnits = entered.units;
  }
  if (taxUnits !== null && scale !== null && !errors.taxMode) {
    result.tax = format(taxUnits, scale);
    if (moneyKnown) result.total = format(subtotal + taxUnits, scale);
  }
  return result;
}
