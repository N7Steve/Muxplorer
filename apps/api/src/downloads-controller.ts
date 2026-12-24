import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AuthGuard } from './auth';
import { location, parse } from './contracts';
import { DownloadAccounts } from './download-accounts';
import { DownloadRouting } from './download-routing';
import { Downloads, maxActiveLimit } from './downloads';
import { safeName } from './paths';

const id = z.uuid().transform((value) => value.toLowerCase());
const url = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => {
    const parsed = URL.parse(value);
    return (
      parsed &&
      !/[\x00-\x20\x7f]/.test(value) &&
      ((!parsed.username &&
        !parsed.password &&
        parsed.hostname &&
        /^https?:\/\//i.test(value) &&
        ['http:', 'https:'].includes(parsed.protocol)) ||
        (parsed.protocol === 'magnet:' &&
          /^magnet:\?/i.test(value) &&
          parsed.searchParams
            .getAll('xt')
            .some((item) => /^urn:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(item))))
    );
  }, 'Introduce un enlace HTTP, HTTPS o magnet de BitTorrent válido.');
const batch = z
  .object({
    links: z
      .array(
        z.strictObject({
          id,
          url,
          ref: z
            .string()
            .regex(/^\d{1,19}$/)
            .optional(),
          name: z.string().min(1).max(240).optional(),
          expectedParts: z.number().int().min(1).max(99999).optional(),
          package: z.strictObject({ id, name: z.string().trim().min(1).max(240) }).optional(),
        }),
      )
      .min(1),
    destination: location.optional(),
  })
  .strict()
  .refine(
    ({ links }) => new Set(links.map((link) => link.id)).size === links.length,
    'Los identificadores del lote deben ser únicos.',
  );
const pagination = z
  .object({
    page: z.coerce.number().int().min(0).max(1_000_000).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(30),
    filter: z
      .enum(['all', 'active', 'paused', 'issues', 'manual', 'completed', 'cancelled'])
      .default('all'),
    query: z.string().trim().max(240).default(''),
  })
  .strict();
const action = z.enum(['pause', 'resume', 'cancel', 'remove', 'publish', 'retry']);
const bulk = z.discriminatedUnion('scope', [
  z.strictObject({
    scope: z.literal('all'),
    action: z.enum(['pause', 'resume', 'clear-finished']),
  }),
  z.strictObject({
    scope: z.literal('ids'),
    ids: z.array(id).min(1).max(200),
    action,
  }),
]);
const accountFields = {
  id: id.optional(),
  label: z.string().trim().min(1).max(80),
};
const secret = z.string().min(1).max(64_000).optional();
// Every login goes through the host's JDownloader connector.
const username = z.string().trim().min(1).max(254);
const builtinAccount = z.discriminatedUnion('provider', [
  z.strictObject({
    ...accountFields,
    provider: z.literal('1fichier'),
    secret: z.string().trim().min(1).max(1024).optional(),
  }),
  z.strictObject({
    ...accountFields,
    provider: z.enum(['1fichier-web', 'mega', 'nitroflare', 'rapidgator', 'terabox']),
    email: z.email().max(254),
    secret,
  }),
  z.strictObject({
    ...accountFields,
    provider: z.enum(['real-debrid', 'katfile']),
    email: username,
    secret,
  }),
]);
const customProvider = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(120)
  .refine(
    (value) =>
      !/^(?:1fichier|1fichier-web|real-debrid|terabox|katfile|nitroflare|rapidgator|mega)$/.test(
        value,
      ) && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(value),
    'Introduce un dominio de proveedor válido (por ejemplo, fileq.net).',
  );
const customAccount = z.strictObject({
  ...accountFields,
  provider: customProvider,
  email: z.string().trim().min(1).max(254).optional(),
  secret,
});
const account = z.union([builtinAccount, customAccount]);
const captchaIdParam = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9-]+$/);
const crawlRequest = z
  .strictObject({
    urls: z.array(url).max(500).optional(),
    password: z.string().trim().min(1).max(240).optional(),
    container: z
      .strictObject({
        name: z
          .string()
          .trim()
          .min(1)
          .max(240)
          .regex(/\.(?:dlc|rsdf|ccf)$/i, 'Formato de contenedor no admitido.'),
        dataBase64: z
          .string()
          .trim()
          .min(1)
          .max(500_000)
          .regex(/^[A-Za-z0-9+/=\s]+$/),
      })
      .optional(),
    cnl: z
      .strictObject({
        crypted: z.string().max(400_000).optional(),
        jk: z.string().max(20_000).optional(),
        k: z.string().max(256).optional(),
        urls: z.string().max(200_000).optional(),
        source: z.string().max(2048).optional(),
        passwords: z.array(z.string().max(240)).max(20).optional(),
      })
      .optional(),
  })
  .refine(
    (val) => Boolean(val.urls?.length || val.container || val.cnl),
    'Indica enlaces, un contenedor DLC/RSDF/CCF o un bloque Click’n’Load.',
  );

@Controller('api/downloads')
@UseGuards(AuthGuard)
export class DownloadsController {
  constructor(
    private readonly downloads: Downloads,
    private readonly accounts: DownloadAccounts,
    private readonly routing: DownloadRouting,
  ) {}

  @Get() list(@Query() query: unknown) {
    const { page, limit, filter, query: name } = parse(pagination, query);
    return this.downloads.list(page, limit, filter, name);
  }

  @Get('status') status() {
    return this.downloads.status();
  }

  @Post() add(@Body() body: unknown) {
    const { links, destination } = parse(batch, body);
    for (const link of links) if (link.name) safeName(link.name);
    return this.downloads.add(links, destination);
  }

  @Post('crawl') crawl(@Body() body: unknown) {
    return this.downloads.crawl(parse(crawlRequest, body));
  }

  @Post('order') order(@Body() body: unknown) {
    const { ids, move } = parse(
      z.strictObject({
        ids: z.array(id).min(1).max(500),
        move: z.enum(['top', 'up', 'down', 'bottom']),
      }),
      body,
    );
    return this.downloads.move(ids, move);
  }

  @Post('priority') priority(@Body() body: unknown) {
    const { ids, priority } = parse(
      z.strictObject({
        ids: z.array(id).min(1).max(500),
        priority: z.enum(['high', 'normal', 'low']),
      }),
      body,
    );
    return this.downloads.prioritize(ids, priority);
  }

  @Post('bulk') bulk(@Body() body: unknown) {
    return this.downloads.bulk(parse(bulk, body));
  }

  @Get('settings') async settings() {
    const supportedHosts = await this.routing.supportedHosts();
    return {
      destination: this.downloads.destination(),
      maxActive: this.downloads.maxActive(),
      accounts: this.accounts.list(),
      ...(supportedHosts.length ? { supportedHosts } : {}),
    };
  }

  @Post('settings') async setSettings(@Body() body: unknown) {
    const { destination, maxActive } = parse(
      z.strictObject({
        destination: location.optional(),
        maxActive: z.number().int().min(1).max(maxActiveLimit).optional(),
      }),
      body,
    );
    if (destination) await this.downloads.setDestination(destination);
    if (maxActive) this.downloads.setMaxActive(maxActive);
    return this.settings();
  }

  @Post('accounts') saveAccount(@Body() body: unknown) {
    return this.routing.saveAccount(parse(account, body));
  }

  @Post('accounts/check') checkAccount(@Body() body: unknown) {
    return this.routing.checkAccount(parse(z.strictObject({ id }), body).id);
  }

  @Post('accounts/remove') removeAccount(@Body() body: unknown) {
    return this.routing.removeAccount(parse(z.strictObject({ id }), body).id);
  }

  @Post('captchas/:captchaId') globalCaptcha(
    @Param('captchaId') rawId: string,
    @Body() body: unknown,
  ) {
    const captchaId = parse(captchaIdParam, rawId);
    const { answer, skip } = parse(
      z
        .strictObject({
          answer: z.string().trim().min(1).max(8192).optional(),
          skip: z.boolean().optional(),
        })
        .refine((val) => Boolean(val.skip || val.answer), 'Indica la respuesta del CAPTCHA.'),
      body,
    );
    if (skip) return this.downloads.skipGlobal(captchaId);
    return this.downloads.answerGlobal(captchaId, answer!);
  }

  @Get(':id') detail(@Param('id') value: string) {
    return this.downloads.get(parse(id, value));
  }

  @Get(':id/location') location(@Param('id') value: string) {
    return this.downloads.result(parse(id, value));
  }

  @Post(':id/captcha') captcha(@Param('id') value: string, @Body() body: unknown) {
    const { captchaId, answer } = parse(
      z.strictObject({ captchaId: captchaIdParam, answer: z.string().trim().min(1).max(8192) }),
      body,
    );
    return this.downloads.answer(parse(id, value), captchaId, answer);
  }

  @Post(':id/:action') command(@Param('id') value: string, @Param('action') operation: string) {
    return this.downloads.command(parse(id, value), parse(action, operation));
  }
}
