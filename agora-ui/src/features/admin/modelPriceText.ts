/** Dollars per one million tokens, as the provider's page writes it: "$0.075", "$4". */
export function dollars(micros: number | null): string {
  if (micros === null) return 'as input';
  return `$${String(micros / 1_000_000)}`;
}
