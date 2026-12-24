/** Message to show for a failed request; the browser's own network errors are in English. */
export function errorText(err: unknown, fallback: string): string {
  if (err instanceof TypeError) return 'Serveur injoignable : vérifiez que l’application est lancée, puis réessayez.';
  return err instanceof Error ? err.message : fallback;
}
