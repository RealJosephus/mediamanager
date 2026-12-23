// Jellyfin applies this identity conversion to all tuner/listings pairs,
// including XMLTV and imported stations with no corresponding plugin installed.
export function nativeTunerChannelId(id: string) {
  return /\.json\.schedulesdirect\.org/iu.test(id)
    ? id.replace(/\.json\.schedulesdirect\.org/giu, '').replace(/^I+/u, '') : id;
}

export function withoutQueryCredential(address: URL, name: string) {
  const url = new URL(address);
  for (const key of [...url.searchParams.keys()]) if (key.toLowerCase() === name.toLowerCase()) url.searchParams.delete(key);
  return url.href;
}

// Native guide rows can outlive the provider that wrote them. Never persist
// or replay an embedded session credential, even during an offline import.
export function nativeGuideImage(address: string) {
  let url;
  try { url = new URL(address); } catch { return address; }
  return url.origin === 'https://json.schedulesdirect.org' && url.pathname.startsWith('/20141201/image/')
    ? withoutQueryCredential(url, 'token') : address;
}
