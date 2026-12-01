import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, TestContext } from './app-factory';

describe('Public legal pages (e2e)', () => {
  let ctx: TestContext;
  let server: App;

  beforeAll(async () => {
    ctx = await createTestApp();
    server = ctx.app.getHttpServer() as App;
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it('serves the authorized seller at the root without auth or a JSON envelope', async () => {
    const response = await request(server).get('/app-ads.txt').expect(200);

    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=3600');
    expect(response.text).toBe(
      'google.com, pub-4899603391202457, DIRECT, f08c47fec0942fa0\n',
    );
    expect(ctx.dataSource.query).not.toHaveBeenCalled();
  });

  it('supports crawler HEAD requests with identical content headers and no body', async () => {
    const response = await request(server).head('/app-ads.txt').expect(200);

    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=3600');
    expect(response.headers['content-length']).toBe('59');
    expect(response.text).toBeUndefined();
  });

  it('does not expose a duplicate prefixed seller endpoint', async () => {
    await request(server).get('/api/v1/app-ads.txt').expect(404);
    await request(server).head('/api/v1/app-ads.txt').expect(404);
    await request(server).post('/app-ads.txt').expect(404);
  });

  it('keeps the legal home under the API prefix and private routes protected', async () => {
    await request(server).get('/legal/home').expect(404);
    await request(server).get('/api/v1/me').expect(401);
  });

  it.each(['home', 'privacy', 'terms', 'location', 'sources'])(
    'serves %s without authentication as HTML',
    async (name) => {
      const response = await request(server)
        .get(`/api/v1/legal/${name}`)
        .expect(200);

      expect(response.headers['content-type']).toMatch(/^text\/html/);
      expect(response.headers['cache-control']).toBe(
        name === 'privacy' ? 'no-store' : 'public, max-age=3600',
      );
      expect(response.headers['content-security-policy']).toContain(
        "default-src 'none'",
      );
      expect(response.text).toContain('패스티코어');
      expect(response.text).toContain('/api/v1/legal/privacy');
      expect(response.text).toContain('/api/v1/legal/terms');
      expect(response.text).toContain('/api/v1/legal/sources');
      expect(response.text).toContain('/api/v1/legal/location');
    },
  );
});
