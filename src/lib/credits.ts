const NANOS_PER_CREDIT = 1_000_000_000n;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

export function creditsToNanos(value: number | string): bigint {
  const source = typeof value === "number" ? numberToDecimal(value) : value.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(source);
  if (!match) throw new Error("invalid_credit_amount");
  const fraction = (match[3] ?? "").padEnd(9, "0").slice(0, 9);
  const nanos = BigInt(match[2]) * NANOS_PER_CREDIT + BigInt(fraction || "0");
  return assertInt64(match[1] === "-" ? -nanos : nanos);
}

export function nanosToCredits(value: bigint | string): number {
  const nanos = typeof value === "bigint" ? value : BigInt(value);
  return Number(nanos) / Number(NANOS_PER_CREDIT);
}

export function nanosToCreditString(value: bigint | string): string {
  const nanos = typeof value === "bigint" ? value : BigInt(value);
  const sign = nanos < 0 ? "-" : "";
  const absolute = nanos < 0 ? -nanos : nanos;
  const whole = absolute / NANOS_PER_CREDIT;
  const fraction = (absolute % NANOS_PER_CREDIT).toString().padStart(9, "0").replace(/0+$/, "");
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

export function normalizeCredits(value: number): number {
  return nanosToCredits(creditsToNanos(value));
}

export function negateNanos(value: bigint): bigint {
  return assertInt64(-value);
}

export function addNanos(left: bigint, right: bigint): bigint {
  return assertInt64(left + right);
}

function numberToDecimal(value: number): string {
  if (!Number.isFinite(value)) throw new Error("invalid_credit_amount");
  if (Math.abs(value) > Number(INT64_MAX / NANOS_PER_CREDIT)) throw new Error("credit_amount_out_of_range");
  return value.toFixed(9);
}

function assertInt64(value: bigint): bigint {
  if (value < INT64_MIN || value > INT64_MAX) throw new Error("credit_amount_out_of_range");
  return value;
}

export { NANOS_PER_CREDIT };
