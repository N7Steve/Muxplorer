import { randomUUID } from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';
type Element = ReturnType<typeof DomUtils.getElementsByTagName>[number];
import type { DownloadCaptcha } from '@muxplorer/shared';
import { HostDownloadError } from './download-provider';
import { browserHeaders, parseHostPage } from './download-pages';

// Free-download flow for file host pages, modelled on JDownloader's XFileSharing plugins:
// the server keeps the session, submits the free-download forms, honours countdowns and
// waits, and only asks a person for the CAPTCHA (which the browser solves on the host's
// own domain). The final link is therefore requested from the server's own IP.

export type CaptchaRequest = Omit<DownloadCaptcha, 'id' | 'expires'>;

export interface FreeFlowIO {
  signal: AbortSignal;
  status(message: string, until?: number): void;
  captcha(challenge: CaptchaRequest): Promise<string>;
}

const widgets = [
  { type: 'turnstile', selector: 'cf-turnstile', field: 'cf-turnstile-response' },
  { type: 'recaptcha', selector: 'g-recaptcha', field: 'g-recaptcha-response' },
  { type: 'hcaptcha', selector: 'h-captcha', field: 'h-captcha-response' },
  { type: 'cutcaptcha', selector: 'cutcaptcha', field: 'cutcaptcha_response' },
] as const;
const files =
  /\.(?:rar|zip|7z|r\d\d|\d{3}|mkv|mp4|m4v|avi|mov|webm|m2ts|ts|iso|img|bin|tar|gz|xz|exe|pdf|epub|flac|mp3|srt)$/i;
const maxSteps = 8;
const limited =
  /(?:till|until|before) (?:the )?next download|between (?:free )?downloads|you (?:have|must|need) to wait|download[- ]limit/i;
const parallelLimit =
  /(?:only|more than)\s*\d*\s*(?:files?|downloads?) at (?:a|the same) time|already downloading/i;
const dailyLimit = /reached (?:the|your) (?:daily )?download[- ]?limit|daily downloads? limit/i;
const maxWait = 3 * 3600_000;

class Session {
  private readonly cookies = new Map<string, string>();
  constructor(private readonly signal: AbortSignal) {}

  async request(url: URL, referer?: string, body?: URLSearchParams) {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      body,
      headers: {
        ...browserHeaders,
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(referer ? { Referer: referer } : {}),
        ...(this.cookies.size
          ? { Cookie: [...this.cookies].map(([key, value]) => key + '=' + value).join('; ') }
          : {}),
      },
      redirect: 'manual',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(20_000)]),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      if (index > 0) this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
    const location = response.headers.get('location');
    const type = response.headers.get('content-type') ?? '';
    const disposition = response.headers.get('content-disposition') ?? '';
    if ((response.status >= 300 && response.status < 400) || /^attachment/i.test(disposition)) {
      await response.body?.cancel();
      return {
        status: response.status,
        html: '',
        url: response.url || url.href,
        redirect: location ? new URL(location, url).href : undefined,
        file: /^attachment/i.test(disposition) || (!!type && !/html|text|json|xml/i.test(type)),
      };
    }
    if (response.ok && !/html|text/i.test(type)) {
      await response.body?.cancel();
      return { status: response.status, html: '', url: url.href, file: true };
    }
    return { status: response.status, html: await response.text(), url: url.href, file: false };
  }

  async image(url: URL, referer: string) {
    const response = await fetch(url, {
      headers: {
        ...browserHeaders,
        Referer: referer,
        Cookie: [...this.cookies].map(([key, value]) => key + '=' + value).join('; '),
      },
      redirect: 'error',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(20_000)]),
    });
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !/^image\/(?:png|jpe?g|gif|webp)$/i.test(type)) throw new Error();
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > 512_000) throw new Error();
    return 'data:' + type + ';base64,' + data.toString('base64');
  }
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

const text = (node: Element) => DomUtils.textContent(node).replace(/\s+/g, ' ').trim();

/** Waiting times that hosts impose between free downloads, in milliseconds. */
export function hostWait(page: string) {
  const pattern =
    /(?:you (?:have|must|need) to wait|please wait|wait(?:ing)?(?: time)?:?|next download (?:in|after)|try again in)\s*(?:<[^>]+>\s*)*(?:(\d+)\s*hours?,?\s*)?(?:(\d+)\s*(?:minutes?|mins?),?\s*)?(?:(\d+)\s*(?:seconds?|secs?))?/gi;
  for (const match of page.matchAll(pattern)) {
    if (!(match[1] || match[2] || match[3])) continue;
    const ms =
      (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000;
    if (ms > 0) return ms;
  }
  return undefined;
}

/** XFileSharing "plain text" captcha: digits positioned with padding-left, as JD solves it. */
export function textCaptcha(container: Element) {
  const digits = DomUtils.getElementsByTagName('span', container.children, true)
    .map((span) => ({
      left: Number(/padding-left:\s*(\d+)px/i.exec(span.attribs.style ?? '')?.[1]),
      value: text(span),
    }))
    .filter((digit) => Number.isFinite(digit.left) && /^\d$/.test(digit.value));
  if (digits.length < 3 || digits.length > 8) return undefined;
  return digits
    .sort((a, b) => a.left - b.left)
    .map((digit) => digit.value)
    .join('');
}

export function finalLink(html: string, page: URL, name?: string) {
  const document = parseDocument(html);
  const anchors = DomUtils.getElementsByTagName('a', document.children, true);
  const host = page.hostname.replace(/^www\./, '');
  const scored: { href: string; score: number }[] = [];
  for (const anchor of anchors) {
    let url: URL;
    try {
      url = new URL(anchor.attribs.href ?? '', page);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(url.protocol)) continue;
    const file = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    const sub = url.hostname.replace(/^www\./, '');
    const server = sub !== host && sub.endsWith('.' + host) && url.pathname.length > 4;
    const isFile = files.test(file) && !/\.html?$/i.test(file);
    if (!server && !isFile) continue;
    if (/\.(?:css|js|png|jpe?g|gif|svg|webp|ico)$/i.test(file)) continue;
    let score = (server ? 2 : 0) + (isFile ? 2 : 0);
    if (anchor.attribs.id === 'dlink' || /\/d\/[a-z0-9]{20,}\//i.test(url.pathname)) score += 4;
    if (name && file.toLowerCase() === name.toLowerCase()) score += 4;
    if (/download|click here|descargar|télécharger/i.test(text(anchor))) score += 1;
    if (/premium|payments|register|login/i.test(url.href)) score -= 6;
    if (score > 2) scored.push({ href: url.href, score });
  }
  return scored.sort((a, b) => b.score - a.score)[0]?.href;
}

interface FormPlan {
  action: URL;
  fields: URLSearchParams;
  countdown: number;
  captcha?: { field: string; challenge: CaptchaRequest } | { field: string; answer: string };
}

async function plan(
  html: string,
  page: URL,
  session: Session,
): Promise<FormPlan | 'cloudflare' | undefined> {
  const document = parseDocument(html);
  const forms = DomUtils.getElementsByTagName('form', document.children, true);
  const inputs = (form: Element) => DomUtils.getElementsByTagName('input', form.children, true);
  const score = (form: Element) => {
    const fields = inputs(form);
    const op = fields.find((input) => input.attribs.name === 'op')?.attribs.value ?? '';
    if (fields.some((input) => input.attribs.type === 'password')) return -1;
    if ((form.attribs.method ?? 'get').toLowerCase() !== 'post') return -1;
    if (/^download[12]$/i.test(op)) return 3;
    if (fields.some((input) => input.attribs.name === 'adz')) return 3; // 1fichier
    if (
      /download|free/i.test(text(form)) &&
      fields.some((input) => input.attribs.type === 'hidden')
    )
      return 1;
    return -1;
  };
  const form = forms
    .map((item) => ({ item, score: score(item) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)[0]?.item;
  if (!form) return /cf-chl-|challenge-platform/i.test(html) ? 'cloudflare' : undefined;

  const fields = new URLSearchParams();
  for (const input of inputs(form)) {
    const { name, type = 'text', value = '' } = input.attribs;
    if (!name || ['submit', 'button', 'image', 'checkbox', 'radio'].includes(type)) continue;
    if (type === 'hidden' || name === 'referer') fields.set(name, value);
  }
  // Prefer the free option where the form offers free and premium buttons.
  const buttons = [
    ...DomUtils.getElementsByTagName('button', form.children, true),
    ...inputs(form).filter((input) => ['submit', 'image'].includes(input.attribs.type ?? '')),
  ];
  const free = buttons.find((button) => /free/i.test(button.attribs.name ?? ''));
  if (free?.attribs.name) fields.set(free.attribs.name, free.attribs.value || '1');
  else if (/^download1$/i.test(fields.get('op') ?? '')) fields.set('method_free', '1');

  const action = new URL(form.attribs.action || page.href, page);
  if (!['http:', 'https:'].includes(action.protocol)) return undefined;
  const scope = [form, ...(form.parent ? [form.parent as Element] : [])];
  const within = (cls: string) =>
    scope
      .flatMap((node) =>
        DomUtils.getElementsByTagName(() => true, (node as Element).children ?? [], true),
      )
      .find((node) => (node.attribs.class ?? '').split(/\s+/).includes(cls));
  const countdown =
    Number(
      /<span[^>]*(?:id|class)=["']?(?:countdown|seconds)[^>]*>\s*(?:<span[^>]*>\s*)?(\d{1,4})\s*</i.exec(
        html,
      )?.[1] ?? 0,
    ) * 1000;

  let captcha: FormPlan['captcha'];
  for (const widget of widgets) {
    const node = within(widget.selector);
    const sitekey = node?.attribs['data-sitekey'] ?? node?.attribs['data-puzzle-id'];
    if (node && sitekey)
      captcha = {
        field: widget.field,
        challenge: {
          type: widget.type,
          sitekey,
          origin: page.origin,
          action: node.attribs['data-action'],
          cdata: node.attribs['data-cdata'],
          ...(node.attribs['data-apikey'] ? { apiKey: node.attribs['data-apikey'] } : {}),
        },
      };
  }
  const code = inputs(form).find((input) => /^(?:code|captcha_code)$/i.test(input.attribs.name));
  if (!captcha && code) {
    const container = DomUtils.getElementsByTagName(() => true, form.children, true).find(
      (node) =>
        node.name === 'div' &&
        DomUtils.getElementsByTagName('span', node.children, true).some((span) =>
          /padding-left/i.test(span.attribs.style ?? ''),
        ),
    );
    const answer = container && textCaptcha(container);
    if (answer) captcha = { field: code.attribs.name, answer };
    else {
      const image = DomUtils.getElementsByTagName('img', form.children, true).find((img) =>
        /captcha/i.test((img.attribs.src ?? '') + ' ' + (img.attribs.class ?? '')),
      );
      if (!image) return undefined;
      captcha = {
        field: code.attribs.name,
        challenge: {
          type: 'image',
          origin: page.origin,
          image: await session.image(new URL(image.attribs.src, page), page.href),
        },
      };
    }
  }
  return { action, fields, countdown, captcha };
}

/** Runs the free-download flow and returns the final link, requested from this server. */
export async function freeDownload(source: URL, io: FreeFlowIO, name?: string) {
  const session = new Session(io.signal);
  let target = source;
  let referer: string | undefined;
  let body: URLSearchParams | undefined;
  let waited = 0;
  let previous = '';
  let repeats = 0;
  const device = randomUUID();
  for (let step = 0; step < maxSteps; step++) {
    io.status(step ? 'Siguiendo la descarga gratuita…' : 'Abriendo la página del proveedor…');
    const page = await session.request(target, referer, body);
    if (page.file) return page.redirect ?? page.url;
    if (page.redirect) {
      const next = new URL(page.redirect);
      if (next.hostname !== target.hostname && files.test(next.pathname)) return next.href;
      referer = target.href;
      target = next;
      body = undefined;
      continue;
    }
    if (page.status === 404 || page.status === 410)
      throw new HostDownloadError(
        'El proveedor indica que el archivo ya no está disponible.',
        'offline',
      );
    const parsed = parseHostPage(page.html);
    if (parsed.offline)
      throw new HostDownloadError(
        'El proveedor indica que el archivo ya no está disponible.',
        'offline',
      );
    const link = finalLink(page.html, target, name ?? parsed.name);
    if (link) return link;

    // Limits come first: XFileSharing keeps them inside the form, hidden until JS runs.
    // Their scripts quote the same sentences, so only markup counts.
    const visible = page.html.replace(/<script[\s\S]*?<\/script>/gi, ' ');
    const wait = limited.test(visible) ? hostWait(visible) : undefined;
    const parallel = parallelLimit.test(visible) ? 60_000 : undefined;
    const pause = wait ?? parallel;
    if (pause) {
      if (waited + pause > maxWait)
        throw new HostDownloadError(
          'El proveedor exige esperar demasiado entre descargas gratuitas. Inténtalo más tarde.',
        );
      waited += pause;
      io.status(
        wait
          ? 'El proveedor exige esperar entre descargas gratuitas.'
          : 'El proveedor solo permite una descarga gratuita a la vez.',
        Date.now() + pause,
      );
      await sleep(pause + 2000, io.signal);
      body = undefined;
      referer = undefined;
      target = source;
      step = -1;
      continue;
    }
    if (dailyLimit.test(visible))
      throw new HostDownloadError(
        'Se alcanzó el límite diario de descargas gratuitas de este proveedor.',
      );

    const pageUrl = target;
    const form = await plan(page.html, pageUrl, session);
    if (form === 'cloudflare' || (!form && parsed.challenge))
      throw new HostDownloadError(
        'El proveedor muestra una comprobación anti-bot al servidor. Usa el navegador.',
        'captcha',
      );
    if (!form) {
      if (parsed.premiumOnly)
        throw new HostDownloadError(
          'Este archivo solo se puede descargar con una cuenta prémium.',
          'account-required',
        );
      break;
    }
    // The same step again means the host rejected the answer (wrong CAPTCHA, too early…).
    const op = form.fields.get('op') ?? form.action.href;
    repeats = op === previous ? repeats + 1 : 0;
    previous = op;
    if (repeats > 1) break;
    for (const [key, value] of form.fields)
      if (/^device_?id$/i.test(key) && !value) form.fields.set(key, device);
    const ready = Date.now() + form.countdown;
    if (form.captcha && 'challenge' in form.captcha) {
      io.status('Esperando que resuelvas el CAPTCHA.');
      form.fields.set(form.captcha.field, await io.captcha(form.captcha.challenge));
      // Some hosts check both names for reCAPTCHA-compatible widgets.
      if (form.captcha.challenge.type === 'turnstile' && !form.fields.has('g-recaptcha-response'))
        form.fields.set('g-recaptcha-response', form.fields.get(form.captcha.field)!);
    } else if (form.captcha) form.fields.set(form.captcha.field, form.captcha.answer);
    if (ready > Date.now()) {
      io.status('Cuenta atrás del proveedor.', ready);
      await sleep(ready - Date.now() + 1000, io.signal);
    }
    referer = pageUrl.href;
    target = form.action;
    body = form.fields;
  }
  throw new HostDownloadError(
    'No se pudo completar la descarga gratuita automáticamente. Resuélvela en el navegador.',
  );
}
