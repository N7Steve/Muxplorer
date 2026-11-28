import { DomUtils, parseDocument } from 'htmlparser2';

// File hosts answer differently (or not at all) to Node's default user agent.
export const browserHeaders = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

export interface HostPage {
  name?: string;
  total?: number;
  offline: boolean;
  /** An anti-bot interstitial (Cloudflare & co.) hides the page contents. */
  challenge: boolean;
  /** The page is a file host download page that the browser must complete. */
  hoster: boolean;
  premiumOnly: boolean;
}

export interface FetchedPage {
  status: number;
  html?: string;
  attachment: boolean;
  redirect?: string;
  mitigated: boolean;
}

const fileName = /^\S.{0,250}\.(?:(?=[a-z0-9]{1,6}$)[a-z0-9]*[a-z][a-z0-9]*|\d{3,5})$/i;
const sizeText = /([\d]+(?:[.,]\d+)?)\s*([kmgt]?)i?b(?:ytes?)?\b/i;
const offline =
  /\bfile (?:not found|doesn.t exist|does not exist|was deleted|was removed|has been (?:removed|deleted)|is no longer available|expired)\b|\bno such file\b|the file you (?:were|are) looking for (?:could not be found|is not available|does not exist)|\bfichier introuvable\b|\barchivo no encontrado\b|\bthis file (?:has been|was) (?:removed|deleted)\b|\bfile unavailable\b/i;
const premiumOnly =
  /\b(?:premium (?:users|accounts?|members) only|only (?:for )?premium (?:users|members)|available (?:only )?for premium)\b/i;
const webPage = /\.(?:html?|xhtml|php|aspx?|jsp)$/i;

export function parseSize(value?: string) {
  const match = value && sizeText.exec(value);
  if (!match) return undefined;
  const number = Number(match[1].replace(',', '.'));
  // File hosts print binary units with decimal labels, as JDownloader assumes.
  const exponent = ' kmgt'.indexOf(match[2].toLowerCase() || ' ');
  const bytes = Math.round(number * 1024 ** Math.max(0, exponent));
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

function candidate(text: string | undefined) {
  if (!text) return undefined;
  let clean = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:download(?:ing)?|descargar)(?:\s+file)?\s*:?\s+/i, '');
  let total: number | undefined;
  clean = clean.replace(/\s*[([]\s*([\d.,]+\s*[kmgt]?i?b)\s*[)\]]/i, (_, size: string) => {
    total = parseSize(size);
    return '';
  });
  // Titles usually end with " - Site" or " | Site"; keep the longest prefix that is a file.
  const pieces = clean.split(/(\s+[-|–—]\s+)/);
  for (let count = pieces.length; count > 0; count -= 2) {
    const name = pieces.slice(0, count).join('').trim();
    if (fileName.test(name) && !webPage.test(name) && !/[<>"/\\]/.test(name))
      return { name, total };
  }
  return undefined;
}

export function parseHostPage(html: string): HostPage {
  const document = parseDocument(html);
  const elements = DomUtils.getElementsByTagName(() => true, document.children, true);
  const byTag = (tag: string) => elements.filter((element) => element.name === tag);
  const input = (name: string) =>
    byTag('input').find((element) => element.attribs.name === name)?.attribs.value;
  const meta = (property: string) =>
    byTag('meta').find(
      (element) => element.attribs.property === property || element.attribs.name === property,
    )?.attribs.content;
  const title = byTag('title')[0];
  const titleText = title ? DomUtils.textContent(title) : '';
  const body = byTag('body')[0];
  const text = DomUtils.textContent(body ?? document)
    .replace(/\s+/g, ' ')
    .slice(0, 200_000);

  const hoster =
    !!input('fname') ||
    /^download[12]$/i.test(input('op') ?? '') ||
    byTag('button').some((element) => /^method_(?:free|premium)$/.test(element.attribs.name ?? ''));
  const challenge =
    /^just a moment|^attention required|^un momento/i.test(titleText.trim()) ||
    /\bcf-chl-|challenge-platform\/h\/[bg]\/orchestrate/i.test(html);

  let found: { name: string; total?: number } | undefined;
  const fname = input('fname')?.trim();
  if (fname && !webPage.test(fname)) found = { name: fname };
  const sources = [
    titleText,
    meta('og:title'),
    /Downloading:\s*([^\n]+?)\s*(?:File size|$)/i.exec(text)?.[1],
    ...['h1', 'h2', 'h3'].flatMap((tag) => byTag(tag).map((node) => DomUtils.textContent(node))),
  ];
  for (const source of sources) {
    const match = candidate(source);
    if (!match) continue;
    if (!found) found = match;
    if (match.name === found.name && match.total) {
      found.total ??= match.total;
      break;
    }
  }
  if (found && !found.total) {
    const labelled = /(?:file\s*size|size|tamaño)\s*:?\s*([\d.,]+\s*[kmgt]?i?b)\b/i.exec(text)?.[1];
    const near = text.indexOf(found.name);
    const after =
      near >= 0
        ? /^\s*[([]?\s*([\d.,]+\s*[kmgt]?i?b)\b/i.exec(
            text.slice(near + found.name.length, near + found.name.length + 40),
          )?.[1]
        : undefined;
    found.total = parseSize(after ?? labelled);
  }
  const notices = byTag('img')
    .map((element) => element.attribs.alt ?? '')
    .join(' ');
  const isOffline = !fname && offline.test(titleText + ' ' + notices + ' ' + text.slice(0, 20_000));
  return {
    name: isOffline ? undefined : found?.name,
    total: isOffline ? undefined : found?.total,
    offline: isOffline,
    challenge: challenge && !found,
    hoster,
    premiumOnly: premiumOnly.test(text),
  };
}

export async function fetchPage(url: URL, limit = 256_000, timeout = 10_000): Promise<FetchedPage> {
  const signal = AbortSignal.timeout(timeout);
  const response = await fetch(url, { headers: browserHeaders, redirect: 'manual', signal });
  const mitigated = response.headers.get('cf-mitigated') === 'challenge';
  const location = response.headers.get('location');
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return {
      status: response.status,
      attachment: false,
      mitigated,
      redirect: location ? new URL(location, url).href : undefined,
    };
  }
  const type = response.headers.get('content-type') ?? '';
  const attachment =
    /^attachment/i.test(response.headers.get('content-disposition') ?? '') ||
    (response.ok && !!type && !/^(?:text\/|application\/(?:xhtml|json|xml))/i.test(type));
  // Only HTML is read: an untyped or binary response may be a large (or slow) file.
  if (attachment || !/html/i.test(type)) {
    await response.body?.cancel();
    return { status: response.status, attachment, mitigated };
  }
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let html = '';
  try {
    while (reader && html.length < limit) {
      const { value, done } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
  return { status: response.status, html, attachment: false, mitigated };
}

/** Mass link checker that XFileSharing hosts (KatFile & co.) expose at `/?op=checkfiles`. */
export async function xfsCheck(origin: string, link: string) {
  const response = await fetch(new URL('/', origin), {
    method: 'POST',
    headers: { ...browserHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ op: 'checkfiles', process: 'Check URLs', list: link }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  const html = await response.text();
  const id = new URL(link).pathname.split('/')[1];
  if (!id) return undefined;
  for (const row of html.split(/<tr[\s>]/i)) {
    if (!row.includes(id)) continue;
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) =>
      cell[1].replace(/<[^>]+>/g, '').trim(),
    );
    if (/not found|deleted|removed/i.test(cells[1] ?? '')) return { offline: true as const };
    if (/found/i.test(cells[1] ?? ''))
      return { offline: false as const, total: parseSize(cells[2]) };
  }
  return undefined;
}

/** 1fichier's public link checker: one `url;name;size` line per link. */
export async function fichierCheck(link: string) {
  const response = await fetch('https://1fichier.com/check_links.pl', {
    method: 'POST',
    headers: { ...browserHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ 'links[]': link }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  const line = (await response.text()).split(/\r?\n/).find((item) => item.includes(';'));
  if (!line) return undefined;
  const [, name, size] = line.split(';');
  if (/not found|deleted/i.test(size ?? '') || !name) return { offline: true as const };
  return { offline: false as const, name, total: Number(size) || undefined };
}
