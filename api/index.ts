/**
 * Vercel serverless entry point for the Raqimo API.
 *
 * Vercel's Node runtime hands this file a native (req, res) pair. A configured
 * NestJS app's underlying Express instance IS a (req, res) handler, so we boot
 * Nest ONCE, cache the Express instance across warm invocations, and delegate.
 *
 * We import the COMPILED output in ../dist (produced by `npm run build` /
 * `nest build`, which is Vercel's buildCommand) rather than ../src — tsc emits
 * the decorator metadata Nest needs at runtime, which Vercel's esbuild would not.
 *
 * The local / long-running entry point is src/main.ts (that one calls listen()).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

// Resolved at build time on Vercel, after `nest build` has produced dist/.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createApp } = require('../dist/bootstrap');

type NodeHandler = (req: IncomingMessage, res: ServerResponse) => void;

let cached: NodeHandler | null = null;
let booting: Promise<NodeHandler> | null = null;

async function getHandler(): Promise<NodeHandler> {
  if (cached) return cached;
  if (!booting) {
    booting = (async () => {
      const app = await createApp();
      await app.init(); // configure everything WITHOUT binding a port
      cached = app.getHttpAdapter().getInstance() as NodeHandler;
      return cached;
    })();
  }
  return booting;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await getHandler();
  app(req, res);
}
