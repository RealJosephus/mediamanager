/** The invariant general format used by .NET Double.ToString(). */
export function invariantDouble(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Object.is(value, -0)) return '-0';
  const [coefficient, exponentText] = value.toExponential().split('e');
  const exponent = Number(exponentText);
  if (exponent >= -4 && exponent < 17) return String(value);
  const power = String(Math.abs(exponent)).padStart(2, '0');
  return coefficient + 'E' + (exponent < 0 ? '-' : '+') + power;
}
