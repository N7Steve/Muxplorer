import { createServer } from 'node:https';

/**
 * The stable JDownloader core only publishes CAPTCHAs in its local API while its MyJDownloader
 * client is running (CaptchaAPISolver.isMyJDownloaderActive). Without it every CAPTCHA fails
 * within milliseconds. The client counts as running while its server is "in maintenance", so it
 * is pointed at this loopback server: no account, no patches and no traffic leaves the container.
 * Newer cores drop the requirement, and then this server is simply not used.
 */
const RETRY_AFTER = 25_000;

// Self-signed for 127.0.0.1. It identifies nobody, so it does not need to be secret.
const pem = (label: string, lines: string[]) =>
  `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
const key = pem('PRIVATE KEY', [
  'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg4dT2r/eZq4yKUowrl4SW51U+cYAb3feK2S3ormBa',
  'uTyhRANCAAQbTs7QXgdp/iaZ5nGReST5V0t/xn391YPLRjBkFYHF9Dr+wleYaWmvOWKDxXGpDNIBCWIbCSFLuXa+',
  'ZTYUwOpu',
]);
const cert = pem('CERTIFICATE', [
  'MIIBfzCCASWgAwIBAgIUYHE9ecV7iU3En82/0ywOLOtK+i4wCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJMTI3LjAu',
  'MC4xMCAXDTI2MTIyNDAwNTYxOVoYDzIxMjYxMTMwMDA1NjE5WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcq',
  'hkjOPQIBBggqhkjOPQMBBwNCAAQbTs7QXgdp/iaZ5nGReST5V0t/xn391YPLRjBkFYHF9Dr+wleYaWmvOWKDxXGp',
  'DNIBCWIbCSFLuXa+ZTYUwOpuo1MwUTAdBgNVHQ4EFgQUqOBDIN2Sz7aMgmads1gi+gdT+/0wHwYDVR0jBBgwFoAU',
  'qOBDIN2Sz7aMgmads1gi+gdT+/0wDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiAjxyqf1PG3wUDJ',
  'HmvfQzsPKgE7V9ziDtMASRqonVlrTgIhAM71JiGrRpBwMh6ywWEUZedOOg5P/9G4nzHiL+n6Ur3D',
]);

/** Settings that JDownloader needs, given the port of the loopback server. */
export const remoteSettings = (port: number) => ({
  serverhost: `127.0.0.1:${port}`,
  email: 'muxplorer@localhost.invalid',
  password: 'muxplorer',
  autoconnectenabledv2: true,
  directconnectmode: 'NONE',
});

export function startRemote(): Promise<number> {
  const server = createServer({ key, cert }, (request, response) => {
    request.resume();
    // JDownloader asks again two seconds after each answer: answer slowly.
    const timer = setTimeout(() => {
      response.writeHead(503, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ src: 'MYJD', type: 'MAINTENANCE' }));
    }, RETRY_AFTER);
    timer.unref();
    response.once('close', () => clearTimeout(timer));
  });
  server.unref();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}
