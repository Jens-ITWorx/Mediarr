/** Deluge fetches the torrent bytes before it calls add_torrent_file. Match its native
 * pre-add traceback only. An HTTP or transport error at the RPC boundary proves nothing. */
const preAddFetch = /in add_torrent_url\r?\n[ \t]+filename = await download_file\(/;

export function isDelugeUrlRateLimit(message: string): boolean {
  return preAddFetch.test(message) &&
    /(?:^|\n)twisted\.web\.error\.Error: 429\s*\]?\s*$/.test(message);
}

export function isDelugeEmptyRedirect(message: string): boolean {
  return preAddFetch.test(message) &&
    /twisted[/\\]web[/\\]client\.py", line \d+, in _handleRedirect\r?\n/.test(message) &&
    /(?:^|\n)ValueError: Invalid URI b''\s*\]?\s*$/.test(message);
}
