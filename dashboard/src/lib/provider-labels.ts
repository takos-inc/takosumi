/** Generic provider-source presentation with no built-in provider catalog. */
export function readableProviderSourceLabel(source: string): string {
  const trimmed = source.trim().replace(/^registry\.opentofu\.org\//u, "");
  const tail = trimmed.split("/").filter(Boolean).at(-1) ?? trimmed;
  const readable = tail.replaceAll(/[_-]+/gu, " ").trim();
  if (!readable) return source;
  if (/^[a-z0-9]{2,3}$/u.test(readable)) return readable.toUpperCase();
  return readable.replace(/\b\p{Ll}/gu, (letter) => letter.toUpperCase());
}

/** Preserve the selected identity even when the API falls back to an opaque ID. */
export function installConnectionLabel(provider: string, id: string, displayName: string, hostOrigin?: string): string {
  const name = displayName.trim();
  const suffix = id.length > 10 ? `…${id.slice(-8)}` : id;
  const label = name && name !== id ? name : `${readableProviderSourceLabel(provider)} · ${suffix}`;
  return hostOrigin ? `${label} · ${hostOrigin}` : label;
}

export function installDestinations(rows: readonly {
  provider: string;
  connectionId: string;
  displayName: string;
  hostOrigin?: string;
}[]): string[] {
  const unique = [...new Map(rows.map((row) => [row.connectionId, row])).values()];
  const labels = unique.map((row) => installConnectionLabel(row.provider, row.connectionId, row.displayName, row.hostOrigin));
  return labels.map((label, i) => labels.indexOf(label) === labels.lastIndexOf(label)
    ? label
    : `${label} (${unique[i]!.connectionId})`);
}
