import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createModuleRegistry } from '../http/module-registry.ts';

interface Captured {
  status: number;
  headers: Record<string, unknown>;
}

interface FakeRes {
  headersSent: boolean;
  writeHead(status: number, headers?: Record<string, unknown>): FakeRes;
  end(): FakeRes;
  setHeader(): FakeRes;
  removeHeader(): FakeRes;
}

function fakeRes(captured: Captured): FakeRes {
  const res: FakeRes = {
    headersSent: false,
    writeHead(status, headers) {
      captured.status = status;
      captured.headers = headers ?? {};
      return res;
    },
    end() {
      return res;
    },
    setHeader() {
      return res;
    },
    removeHeader() {
      return res;
    },
  };
  return res;
}

async function callModule(headers: Record<string, string>, allowed: string | undefined): Promise<Captured> {
  if (allowed === undefined) delete process.env.ALLOWED_ORIGINS;
  else process.env.ALLOWED_ORIGINS = allowed;

  const registry = createModuleRegistry();
  registry.registerModule({
    name: 'demo',
    routes: [
      {
        path: '/api/modules/demo/ping',
        handler: (_url, _req, res) => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            Vary: 'Accept-Encoding',
          });
          res.end('{}');
        },
      },
    ],
  });

  const captured: Captured = { status: 0, headers: {} };
  const handled = await registry.dispatch(
    new URL('http://localhost:5173/api/modules/demo/ping'),
    { method: 'GET', headers } as unknown as IncomingMessage,
    fakeRes(captured) as unknown as ServerResponse,
  );
  assert.equal(handled, true);
  assert.equal(captured.status, 200);
  return captured;
}

const noOrigin = await callModule({ host: 'localhost:5173' }, undefined);
assert.equal(noOrigin.headers['Access-Control-Allow-Origin'], undefined);
assert.equal(noOrigin.headers.Vary, 'Accept-Encoding');

const foreign = await callModule({ host: 'localhost:5173', origin: 'https://evil.test' }, undefined);
assert.equal(foreign.headers['Access-Control-Allow-Origin'], undefined);

const sameOrigin = await callModule({ host: 'localhost:5173', origin: 'http://localhost:5173' }, undefined);
assert.equal(sameOrigin.headers['Access-Control-Allow-Origin'], 'http://localhost:5173');
assert.equal(sameOrigin.headers.Vary, 'Accept-Encoding, Origin');

const allowlisted = await callModule({ host: 'localhost:5173', origin: 'https://app.test' }, 'https://app.test');
assert.equal(allowlisted.headers['Access-Control-Allow-Origin'], 'https://app.test');

delete process.env.ALLOWED_ORIGINS;
console.log('module-private-cors: ok');
