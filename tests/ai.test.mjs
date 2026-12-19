import test from 'node:test';
import assert from 'node:assert/strict';
import { aiClient } from '../src/ai.mjs';
test('host AI session is scoped and closed even on failure', async () => {
  for (const success of [true, false]) {
    const paths = [];
    const ai = aiClient({ XANGI_EXTENSION_HOST_URL: 'http://localhost:1234' }, async (url, opts) => {
      const path = new URL(url).pathname;
      paths.push(path);
      assert.equal(opts.headers.Authorization, undefined);
      if (path === '/api/sessions') return Response.json({ sessionId: 'test' });
      if (path === '/api/chat')
        return new Response(
          success ? 'event: done\ndata: {"response":"ok"}\n\n' : 'event: error\ndata: {}\n\n',
        );
      return Response.json({});
    });
    const result = ai.run('調査', new AbortController().signal);
    if (success) assert.equal(await result, 'ok');
    else await assert.rejects(result);
    assert.deepEqual(paths, ['/api/sessions', '/api/chat', '/api/sessions/test/close']);
  }
});
