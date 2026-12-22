import { createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { WSClient } from './sdk.js';

describe('Lark SDK WSClient handshake timeout & close safety', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];
  const sockets = new Set<Socket>();

  afterEach(async () => {
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  });

  async function startHangingTcpServer(): Promise<number> {
    const server = createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      // Intentionally never respond to the HTTP Upgrade handshake.
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    return (server.address() as AddressInfo).port;
  }

  it('does not throw an unhandled error event when handshakeTimeoutMs terminates a CONNECTING WebSocket', async () => {
    const port = await startHangingTcpServer();
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);

    try {
      const client = new WSClient({
        appId: 'cli_a1b2c3d4e5f60708',
        appSecret: 'test-secret',
        handshakeTimeoutMs: 120
      });
      const internal = client as unknown as {
        wsConfig: { updateWs: (patch: Record<string, unknown>) => void };
        connect: () => Promise<boolean>;
      };
      internal.wsConfig.updateWs({ connectUrl: `ws://127.0.0.1:${port}/ws` });

      const connected = await internal.connect();
      expect(connected).toBe(false);

      // Give ws abortHandshake() nextTick / socket teardown time to flush.
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('does not throw an unhandled error event when close({ force: true }) terminates a CONNECTING WebSocket', async () => {
    const port = await startHangingTcpServer();
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);

    try {
      const client = new WSClient({
        appId: 'cli_a1b2c3d4e5f60708',
        appSecret: 'test-secret'
      });
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const internal = client as unknown as {
        wsConfig: { setWSInstance: (instance: WebSocket | null) => void };
      };
      internal.wsConfig.setWSInstance(ws);

      client.close({ force: true });

      await new Promise(resolve => setTimeout(resolve, 150));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
